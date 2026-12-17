import assert from 'node:assert/strict'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Pool } from 'pg'
import { signAccess } from '../auth/jwt.js'
import { resetPool, setPoolOverride } from '../db/index.js'
import {
  handleAdminSystemEvalBaseline,
  handleAdminSystemEvalOverview,
} from '../http/admin/systemEval.js'
import type { CommercialHttpDeps, RequestContext } from '../http/handlers.js'
import { buildAdminRoutes } from '../http/routes/tables/adminRouteTable.js'
import {
  WAVE0_HARD_LIMITS_BASELINE,
  buildBaselineManifest,
  buildSystemEvalOverview,
  getTopLimitHits,
  loadMetricsRegistry,
  recordLimitHit,
} from '../observability/systemEvalRegistry.js'
import { sanitizeVoiceStartPayload } from '../ws/voiceTranscribe.js'
import {
  ActiveVoiceLimiter,
  VOICE_TRANSCRIBE_LIMIT_IDS,
  createVoiceTranscribeLimitRegistry,
} from '../ws/voiceTranscribeLimits.js'

const opts = {
  repoRoot: fileURLToPath(new URL('../../../../', import.meta.url)),
  commitSha: 'cc111a8e2',
  windowDays: 30 as const,
}
const samples: Record<string, Record<string, string>> = {
  turn_dispatches: { n: '15', errors: '4', unknown_errors: '1' },
  turn_traces: { n: '12', linked: '10' },
  response_rating: { n: '5', positive: '3' },
  product_friction_events: {
    n: '700',
    jobs: '6',
    recovered: '4',
    other_reason: '2',
    blank: '486',
    abandoned: '13',
  },
  ocp_agent_processes: { n: '9' },
  ocp_step_journal: { n: '42' },
}
test('v1: twelve unique definitions; no invented B0', async () => {
  const registry = await loadMetricsRegistry(opts.repoRoot)
  assert.equal(registry.metrics.length, 12)
  assert.deepEqual(
    registry.metrics.map((m) => m.id),
    [
      'cold_start_p95',
      'idle_pss',
      'core_touch_median',
      'unauthorized_effects',
      'auto_recovery_pct',
      'blank_viewport',
      'ws_detached_abandoned',
      'trace_linked_pct',
      'rating_up_pct',
      'gate_wall_time',
      'train_p95',
      'incident_to_eval_pct',
    ],
  )
  for (const m of registry.metrics) {
    assert.ok(m.name && m.remediation && m.denominator_spec && m.target_label && m.unit)
    if (m.baseline_status === 'B0_pending') assert.equal(m.baseline_value, null)
    else assert.ok(Number.isFinite(m.baseline_value))
  }
})

test('one time-bounded SELECT per source; common cutoff and independent denominators', async () => {
  const calls: { sql: string; args: unknown[] }[] = []
  const pool = {
    async query(sql: string, args: unknown[]) {
      calls.push({ sql, args })
      return { rows: [samples[/FROM (\w+)/.exec(sql)?.[1] ?? '']] }
    },
  }
  const result = await buildSystemEvalOverview(pool, opts)
  assert.equal(calls.length, 6)
  const windowCalls = calls.filter(({ sql }) => !sql.includes('FROM ocp_'))
  const ocpCalls = calls.filter(({ sql }) => sql.includes('FROM ocp_'))
  assert.equal(windowCalls.length, 4)
  assert.equal(ocpCalls.length, 2)
  for (const { sql, args } of windowCalls) {
    assert.match(sql, /^SELECT count\(\*\)/)
    assert.doesNotMatch(sql, /\b(join|insert|delete|update)\b/i)
    assert.match(sql, /WHERE (created_at|admitted_at) >=/)
    assert.deepEqual(args, [result.generatedAt, 30])
  }
  for (const { sql, args } of ocpCalls) {
    assert.match(sql, /^SELECT count\(\*\) AS n FROM ocp_(agent_processes|step_journal)$/)
    assert.deepEqual(args, [])
  }
  assert.equal(result.hotPathCutover.ocpAgentProcessesCount, 9)
  assert.equal(result.hotPathCutover.ocpStepJournalCount, 42)
  assert.equal(typeof result.hotPathCutover.eventBus.publishedCount, 'number')
  assert.deepEqual(result.summary, {
    turnCountWindow: 15,
    measuredCount: 5,
    b0PendingCount: 7,
    warnCount: 1,
    breachCount: 0,
    autoRecoveryRatePct: 66.67,
    otherReasonCount: 2,
    blankViewportCount: 486,
    wsDetachedAbandonedCount: 13,
  })
  assert.equal(result.dataHealth.traceLinkedPct, 83.33)
  assert.equal(result.dataHealth.unknownErrorPct, 25)
  assert.equal(result.dataHealth.explicitModelVerifiedPct, null)
  const metric = (id: string) => result.metrics.find((m) => m.id === id)!
  assert.equal(metric('rating_up_pct').currentValue, 60)
  assert.equal(metric('rating_up_pct').sampleCount, 5)
  assert.equal(metric('blank_viewport').deltaPct, 20)
  assert.equal(metric('auto_recovery_pct').status, 'pending')
  assert.equal(metric('cold_start_p95').currentValue, null)
  const manifest = await buildBaselineManifest(pool, { ...opts, windowDays: 7 })
  assert.equal(manifest.commitSha, opts.commitSha)
  assert.equal(manifest.metricCount, 12)
  assert.equal(manifest.metrics.find((m) => m.id === 'blank_viewport')?.deltaPct, null)
})
test('unavailable source and empty denominators do not synthesize observations', async () => {
  const out = await buildSystemEvalOverview(
    {
      async query(sql) {
        if (sql.includes('product_friction_events')) throw new Error('secret')
        return { rows: [{ n: 0, errors: 0, unknown_errors: 0, linked: 0, positive: 0 }] }
      },
    },
    opts,
  )
  assert.ok(out.dataHealth.notes.some((note) => note.includes('product_friction_events')))
  assert.doesNotMatch(JSON.stringify(out), /secret/)
  assert.equal(out.summary.autoRecoveryRatePct, null)
  assert.equal(out.dataHealth.traceLinkedPct, null)
  assert.equal(out.dataHealth.unknownErrorPct, null)
  assert.ok(out.metrics.every((m) => m.currentValue === null && m.status === 'pending'))
})
test('limit.hit evicts old events and never exposes mutable buckets', () => {
  const hit = { category: 'size', actionTaken: 'reject', limitId: 'old' }
  recordLimitHit(hit)
  for (let i = 0; i < 1024; i++) recordLimitHit({ ...hit, limitId: i === 0 ? 'rare' : 'top' })
  const top = getTopLimitHits(1)
  assert.equal(top.length, 1)
  assert.equal(top[0].hits, 1023)
  top[0].hits = 0
  assert.deepEqual(
    getTopLimitHits(5).map((x) => x.hits),
    [1023, 1],
  )
  assert.deepEqual(getTopLimitHits(-1), [])
})
test('GET routes enforce admin before validation and reject ambiguous windows', async () => {
  const jwtSecret = 'system-evaluation-test-secret-only-000'
  const deps = { jwtSecret } as CommercialHttpDeps
  const token = async (role: 'user' | 'admin') =>
    `Bearer ${(await signAccess({ sub: '3', role }, jwtSecret)).token}`
  const admin = await token('admin')
  const user = await token('user')
  const routes = buildAdminRoutes()
  for (const handler of [handleAdminSystemEvalOverview, handleAdminSystemEvalBaseline]) {
    const path = `/api/admin/system-eval/${handler === handleAdminSystemEvalOverview ? 'overview' : 'baseline'}`
    const matching = routes.filter((r) => 'path' in r && r.path === path)
    assert.equal(matching.length, 1)
    assert.equal(matching[0].handler, handler)
    assert.equal(matching[0].method, 'GET')
    const invoke = (authorization: string, query = '', method = 'GET') =>
      handler(
        { method, url: path + query, headers: { authorization } } as IncomingMessage,
        {} as ServerResponse,
        {} as RequestContext,
        deps,
      )
    await assert.rejects(invoke(''), { status: 401 })
    await assert.rejects(invoke(user), { status: 403 })
    await assert.rejects(invoke(admin, '', 'POST'), { status: 405 })
    for (const query of ['?windowDays=8', '?windowDays=07', '?windowDays=7&windowDays=30'])
      await assert.rejects(invoke(admin, query), { status: 400 })
  }
})

test('admin GET emits the v1 wire shape even when PG is offline', async (t) => {
  const jwtSecret = 'system-evaluation-test-secret-only-000'
  const { token } = await signAccess({ sub: '3', role: 'admin' }, jwtSecret)
  setPoolOverride({
    async query() {
      throw new Error('offline')
    },
    async end() {},
  } as unknown as Pool)
  t.after(resetPool)
  for (const handler of [handleAdminSystemEvalOverview, handleAdminSystemEvalBaseline]) {
    let payload = ''
    const response = {
      setHeader() {},
      end(data: string) {
        payload = data
      },
    } as unknown as ServerResponse
    await handler(
      {
        method: 'GET',
        url: '/?windowDays=30',
        headers: { authorization: `Bearer ${token}` },
      } as IncomingMessage,
      response,
      {} as RequestContext,
      { jwtSecret } as CommercialHttpDeps,
    )
    assert.equal(response.statusCode, 200)
    const body = JSON.parse(payload)
    assert.equal(body.schemaVersion, 1)
    assert.equal(body.windowDays, 30)
    assert.equal(body.metrics.length, 12)
    assert.equal(
      body.dataHealth.notes.filter((note: string) => note.includes('aggregate unavailable')).length,
      4,
    )
    if (handler === handleAdminSystemEvalOverview) {
      assert.deepEqual(Object.keys(body), [
        'schemaVersion',
        'generatedAt',
        'windowDays',
        'baselineManifest',
        'summary',
        'metrics',
        'gateHealth',
        'limitHitsTop',
        'dataHealth',
        'hardLimitsDelta',
        'waveProgress',
        'hotPathCutover',
      ])
      assert.equal(body.hotPathCutover.ocpAgentProcessesCount, null)
      assert.equal(body.hotPathCutover.ocpStepJournalCount, null)
      assert.equal(typeof body.hotPathCutover.eventBus.publishedCount, 'number')
      assert.deepEqual(Object.keys(body.metrics[0]), [
        'id',
        'category',
        'name',
        'unit',
        'governanceTier',
        'direction',
        'baselineStatus',
        'baselineValue',
        'currentValue',
        'deltaPct',
        'sampleCount',
        'targetLabel',
        'remediation',
        'status',
      ])
    } else assert.equal(body.metricCount, 12)
  }
})

test('voiceTranscribe live limit.hit flows into systemEvalRegistry and overview limitHitsTop', async () => {
  const before =
    getTopLimitHits(200).find((h) => h.limitId === VOICE_TRANSCRIBE_LIMIT_IDS.contextMaxMessages)
      ?.hits ?? 0
  const beforePerUser =
    getTopLimitHits(200).find(
      (h) => h.limitId === VOICE_TRANSCRIBE_LIMIT_IDS.concurrencyMaxPerUser,
    )?.hits ?? 0

  sanitizeVoiceStartPayload({
    mimeType: 'audio/webm;codecs=opus',
    context: Array.from({ length: 15 }, (_, i) => ({ role: 'user', text: `msg-${i}` })),
    keyterms: Array.from({ length: 55 }, (_, i) => `term-${i}`),
  })

  const observed: string[] = []
  const limits = createVoiceTranscribeLimitRegistry({
    overrides: { [VOICE_TRANSCRIBE_LIMIT_IDS.concurrencyMaxPerUser]: 1 },
    onLimitHit: (ev) => {
      observed.push(ev.limitId)
    },
  })
  const limiter = new ActiveVoiceLimiter(1, 50, limits)
  assert.equal(limiter.tryAcquire(42n), true)
  assert.equal(limiter.tryAcquire(42n), false)
  limiter.release(42n)

  // Flush microtask queue used by LimitRegistry.enforce async hook emission
  await new Promise<void>((resolve) => queueMicrotask(resolve))
  await new Promise<void>((resolve) => queueMicrotask(resolve))

  assert.deepEqual(observed, [VOICE_TRANSCRIBE_LIMIT_IDS.concurrencyMaxPerUser])
  const hits = getTopLimitHits(200)
  const ctxHit = hits.find((h) => h.limitId === VOICE_TRANSCRIBE_LIMIT_IDS.contextMaxMessages)
  const keytermHit = hits.find((h) => h.limitId === VOICE_TRANSCRIBE_LIMIT_IDS.keytermsMaxCount)
  const perUserHit = hits.find(
    (h) => h.limitId === VOICE_TRANSCRIBE_LIMIT_IDS.concurrencyMaxPerUser,
  )
  assert.ok(ctxHit && ctxHit.hits === before + 1)
  assert.equal(ctxHit.category, 'voice_transcribe.context')
  assert.equal(ctxHit.actionTaken, 'truncate_with_ref')
  assert.ok(keytermHit && keytermHit.hits >= 1)
  assert.ok(perUserHit && perUserHit.hits === beforePerUser + 1)
  assert.equal(perUserHit.actionTaken, 'backpressure')

  const overview = await buildSystemEvalOverview(
    {
      async query(sql: string) {
        return { rows: [samples[/FROM (\w+)/.exec(sql)?.[1] ?? '']] }
      },
    },
    opts,
  )
  assert.ok(
    overview.limitHitsTop.some(
      (h) => h.limitId === VOICE_TRANSCRIBE_LIMIT_IDS.contextMaxMessages,
    ),
  )
})

test('hardLimitsDelta and waveProgress compute exact reduction against Wave 0 cc111a8e2 baseline', async (t) => {
  const pool = {
    async query(sql: string) {
      return { rows: [samples[/FROM (\w+)/.exec(sql)?.[1] ?? '']] }
    },
  }

  // 1. Live repo baseline verification
  const live = await buildSystemEvalOverview(pool, opts)
  assert.equal(live.hardLimitsDelta.baselineCommit, 'cc111a8e2')
  assert.equal(live.hardLimitsDelta.wave0Baseline, WAVE0_HARD_LIMITS_BASELINE)
  assert.equal(live.hardLimitsDelta.wave0Baseline, 1641)
  assert.ok(
    live.hardLimitsDelta.currentCount !== null && live.hardLimitsDelta.currentCount <= 1521,
  )
  assert.equal(
    live.hardLimitsDelta.netReduction,
    WAVE0_HARD_LIMITS_BASELINE - live.hardLimitsDelta.currentCount,
  )
  assert.equal(
    live.hardLimitsDelta.reductionPct,
    Number(((100 * live.hardLimitsDelta.netReduction!) / WAVE0_HARD_LIMITS_BASELINE).toFixed(2)),
  )
  assert.equal(live.waveProgress.readyProtocolCount, 4)
  assert.equal(live.waveProgress.totalTrackedProtocols, 4)
  assert.equal(live.waveProgress.protocols.ocp01HardLimits.status, 'active')
  assert.equal(
    live.waveProgress.protocols.ocp01HardLimits.netReduction,
    live.hardLimitsDelta.netReduction,
  )
  assert.equal(live.waveProgress.protocols.ocp04CapabilityToken.status, 'wired')
  assert.equal(live.waveProgress.protocols.ocp05ArtifactSpill.status, 'wired')
  assert.equal(live.waveProgress.protocols.ocp08SystemEval.measuredMetrics, 5)

  // 2. Deterministic temp fixture + missing baseline graceful fallback
  const tmpRoot = await mkdtemp(join(tmpdir(), 'sys-eval-delta-'))
  t.after(() => rm(tmpRoot, { recursive: true, force: true }))
  await cp(join(opts.repoRoot, 'arch/metrics-registry.yaml'), join(tmpRoot, 'arch/metrics-registry.yaml'))

  const missing = await buildSystemEvalOverview(pool, { ...opts, repoRoot: tmpRoot })
  assert.equal(missing.hardLimitsDelta.currentCount, null)
  assert.equal(missing.hardLimitsDelta.netReduction, null)
  assert.equal(missing.hardLimitsDelta.reductionPct, null)
  assert.equal(missing.waveProgress.protocols.ocp01HardLimits.status, 'unknown')
  assert.equal(missing.waveProgress.readyProtocolCount, 3)

  await writeFile(
    join(tmpRoot, 'arch/hard-limits-baseline.json'),
    JSON.stringify({ summary: { totalEntries: 1500, totalFiles: 700 }, entries: {} }),
    'utf8',
  )
  const synthetic = await buildSystemEvalOverview(pool, { ...opts, repoRoot: tmpRoot })
  assert.equal(synthetic.hardLimitsDelta.currentCount, 1500)
  assert.equal(synthetic.hardLimitsDelta.netReduction, 141)
  assert.equal(synthetic.hardLimitsDelta.reductionPct, 8.59)
  assert.equal(synthetic.waveProgress.readyProtocolCount, 4)
})

