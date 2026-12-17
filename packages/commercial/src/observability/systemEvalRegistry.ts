import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { LimitHitEvent } from '@openclaude/kernel'
import { getLegacyDispatchSunsetStatus } from '../dispatch/ocpProcessLifecycleHook.js'
import { emitRuntimeLimitHit, getRuntimeEventBus } from './runtimeEventBus.js'

const categories = [
  'os_perf',
  'extensibility',
  'safety',
  'reliability',
  'observability',
  'dev_velocity',
  'rsi',
] as const
const tiers = ['hard_gate', 'trend_guardrail', 'pure_telemetry'] as const
const directions = ['lower_is_better', 'higher_is_better', 'exact_target'] as const

/** Wave 0 frozen hard-limit baseline count at commit `cc111a8e2`. */
export const WAVE0_HARD_LIMITS_BASELINE = 1641

interface Definition {
  id: string
  category: (typeof categories)[number]
  name: string
  unit: string
  governance_tier: (typeof tiers)[number]
  direction: (typeof directions)[number]
  baseline_status: 'measured' | 'B0_pending'
  baseline_value: number | null
  target_label: string
  remediation: string
  denominator_spec: string
}
interface Registry {
  baseline_commit: string
  version: string
  sunset_rule_days: number
  metrics: Definition[]
}

// YAML 1.2 JSON subset: no implicit types, tags, anchors or parser dependency.
export async function loadMetricsRegistry(repoRoot: string): Promise<Registry> {
  const registry = JSON.parse(
    await readFile(join(repoRoot, 'arch/metrics-registry.yaml'), 'utf8'),
  ) as Registry
  const seen = new Set<string>()
  if (
    typeof registry.version !== 'string' ||
    !/^1\.\d+\.\d+$/.test(registry.version) ||
    !/^[a-f0-9]{7,40}$/.test(registry.baseline_commit) ||
    registry.sunset_rule_days !== 90 ||
    !Array.isArray(registry.metrics) ||
    registry.metrics.length !== 12
  )
    throw new Error('Invalid metrics registry header')
  for (const m of registry.metrics) {
    if (
      ![m.id, m.name, m.unit, m.target_label, m.remediation, m.denominator_spec].every(
        (x) => typeof x === 'string' && x.trim(),
      ) ||
      !/^[a-z][a-z0-9_]*$/.test(m.id) ||
      seen.has(m.id) ||
      !categories.includes(m.category) ||
      !tiers.includes(m.governance_tier) ||
      !directions.includes(m.direction) ||
      !(m.baseline_status === 'measured'
        ? Number.isFinite(m.baseline_value)
        : m.baseline_status === 'B0_pending' && m.baseline_value === null)
    )
      throw new Error('Invalid metric definition')
    seen.add(m.id)
  }
  if (categories.some((c) => !registry.metrics.some((m) => m.category === c)))
    throw new Error('Missing metric category')
  return registry
}

interface LimitHit {
  limitId: string
  category: string
  actionTaken: string
}
interface Bucket extends LimitHit {
  hits: number
  lastHitAt: string
}
const ring = new Array<Bucket>(1024)
let cursor = 0
export function recordLimitHit({ limitId, category, actionTaken }: LimitHit) {
  ring[cursor] = {
    limitId: limitId.slice(0, 128),
    category: category.slice(0, 64),
    actionTaken: actionTaken.slice(0, 64),
    hits: 1,
    lastHitAt: new Date().toISOString(),
  }
  cursor = (cursor + 1) % ring.length
}
export function recordLimitHitEvent(event: LimitHitEvent): void {
  recordLimitHit({
    limitId: event.limitId,
    category: event.domain,
    actionTaken: event.actionTaken,
  })
  emitRuntimeLimitHit({
    limitId: event.limitId,
    actual: event.actual,
    ceiling: event.cap,
    scope: event.domain,
  })
}
export function getTopLimitHits(
  limit = 10,
): Array<LimitHit & { hits: number; lastHitAt: string | null }> {
  const groups = new Map<string, Bucket>()
  for (const hit of ring) {
    if (!hit) continue
    const key = JSON.stringify([hit.limitId, hit.category, hit.actionTaken])
    const group = groups.get(key)
    if (!group) groups.set(key, { ...hit })
    else {
      group.hits++
      if (group.lastHitAt < hit.lastHitAt) group.lastHitAt = hit.lastHitAt
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.hits - a.hits || b.lastHitAt.localeCompare(a.lastHitAt))
    .slice(0, Math.max(0, limit))
}

interface PoolReader {
  query(sql: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}
interface Options {
  repoRoot: string
  commitSha: string
  windowDays?: 7 | 30
}
async function hardLimits(root: string): Promise<number | null> {
  try {
    const file = JSON.parse(await readFile(join(root, 'arch/hard-limits-baseline.json'), 'utf8'))
    const count =
      file.summary?.totalEntries ??
      file.summary?.totalHardLimits ??
      file.summary?.total ??
      file.totalHardLimits ??
      file.totalEntries ??
      file.total ??
      file.entries?.length ??
      file.limits?.length ??
      (Array.isArray(file) ? file.length : null)
    return Number.isSafeInteger(count) && count >= 0 ? count : null
  } catch {
    return null
  }
}

const pct = (a: number, b: number) =>
  Number.isFinite(a) && b > 0 ? Number(((100 * a) / b).toFixed(2)) : null
type Reading = [number | null, number]
function metricRow(m: Definition, [value, n]: Reading, days: number) {
  const currentValue = n > 0 ? value : null
  const baseline = m.baseline_value
  const comparable = m.unit !== 'events' || days === 30
  const deltaPct =
    currentValue === null || baseline === null || !comparable
      ? null
      : pct(currentValue - baseline, Math.abs(baseline))
  let status: 'ok' | 'pending' | 'warn' | 'breach' = 'pending'
  if (currentValue !== null && baseline !== null && comparable) {
    status = 'ok'
    const worse =
      m.direction === 'exact_target'
        ? currentValue !== baseline
        : m.direction === 'lower_is_better'
          ? currentValue > baseline
          : currentValue < baseline
    if (worse && m.governance_tier === 'hard_gate') status = 'breach'
    if (
      worse &&
      m.governance_tier === 'trend_guardrail' &&
      (deltaPct === null || Math.abs(deltaPct) > 15)
    )
      status = 'warn'
  }
  return {
    id: m.id,
    category: m.category,
    name: m.name,
    unit: m.unit,
    governanceTier: m.governance_tier,
    direction: m.direction,
    baselineStatus: m.baseline_status,
    baselineValue: baseline,
    currentValue,
    deltaPct,
    sampleCount: n,
    targetLabel: m.target_label,
    remediation: m.remediation,
    status,
  }
}

export async function buildSystemEvalOverview(
  pool: PoolReader,
  { windowDays = 7, commitSha, repoRoot }: Options,
) {
  if (windowDays !== 7 && windowDays !== 30) throw new RangeError('windowDays')
  const generatedAt = new Date().toISOString()
  const notes: string[] = []
  // Identical half-open window on every source; static parameterized SQL only (SEC-SAST clean).
  const SQL_TURN_DISPATCHES =
    "SELECT count(*) AS n, count(*) filter(where outcome in ('crashed','executed_error','not_accepted')) as errors, " +
    "count(*) filter(where outcome in ('crashed','executed_error','not_accepted') and coalesce(lower(trim(failure_code)),'') in ('','unknown','other')) as unknown_errors " +
    "FROM turn_dispatches WHERE admitted_at >= $1::timestamptz - $2::int * interval '24 hours' AND admitted_at < $1::timestamptz"
  const SQL_TURN_TRACES =
    "SELECT count(*) AS n, count(dispatch_id) as linked FROM turn_traces " +
    "WHERE created_at >= $1::timestamptz - $2::int * interval '24 hours' AND created_at < $1::timestamptz"
  const SQL_FRICTION_EVENTS =
    "SELECT count(*) AS n, count(*) filter(where stage='recovery_job' and outcome in ('recovered','failed')) as jobs, " +
    "count(*) filter(where stage='recovery_job' and outcome='recovered') as recovered, " +
    "count(*) filter(where reason='other') as other_reason, " +
    "count(*) filter(where code ~ '^TIMELINE_BLANK_VIEWPORT(_|$)') as blank, " +
    "count(*) filter(where code='USER_WS_DETACHED' and outcome='abandoned') as abandoned " +
    "FROM product_friction_events WHERE created_at >= $1::timestamptz - $2::int * interval '24 hours' AND created_at < $1::timestamptz"
  const SQL_RESPONSE_RATING =
    "SELECT count(*) AS n, count(*) filter(where rating='up') as positive FROM response_rating " +
    "WHERE created_at >= $1::timestamptz - $2::int * interval '24 hours' AND created_at < $1::timestamptz"
  const SQL_OCP_AGENT_PROCESSES = 'SELECT count(*) AS n FROM ocp_agent_processes'
  const SQL_OCP_STEP_JOURNAL = 'SELECT count(*) AS n FROM ocp_step_journal'

  async function runStaticAggregate(table: string, sql: string) {
    try {
      const { rows } = await pool.query(sql, [generatedAt, windowDays])
      if (rows[0]?.n == null) throw new Error('Missing count')
      const result: Record<string, number> = {}
      for (const [key, value] of Object.entries(rows[0])) {
        const count = Number(value)
        if (value == null || !Number.isSafeInteger(count) || count < 0)
          throw new Error('Invalid count')
        result[key] = count
      }
      return result
    } catch {
      notes.push(`${table}: aggregate unavailable`)
      return {} as Record<string, number>
    }
  }
  async function runOptionalTableCount(sql: string): Promise<number | null> {
    try {
      const { rows } = await pool.query(sql, [])
      const raw = rows[0]?.n
      const count = Number(raw)
      return raw != null && Number.isSafeInteger(count) && count >= 0 ? count : null
    } catch {
      return null
    }
  }
  const [
    registry,
    totalHardLimitsBaseline,
    d,
    t,
    f,
    r,
    ocpAgentProcessesCount,
    ocpStepJournalCount,
  ] = await Promise.all([
    loadMetricsRegistry(repoRoot),
    hardLimits(repoRoot),
    runStaticAggregate('turn_dispatches', SQL_TURN_DISPATCHES),
    runStaticAggregate('turn_traces', SQL_TURN_TRACES),
    runStaticAggregate('product_friction_events', SQL_FRICTION_EVENTS),
    runStaticAggregate('response_rating', SQL_RESPONSE_RATING),
    runOptionalTableCount(SQL_OCP_AGENT_PROCESSES),
    runOptionalTableCount(SQL_OCP_STEP_JOURNAL),
  ])
  const autoRecoveryRatePct = pct(f.recovered, f.jobs)
  const traceLinkedPct = pct(t.linked, t.n)
  const readings = new Map<string, Reading>([
    ['auto_recovery_pct', [autoRecoveryRatePct, f.jobs ?? 0]],
    ['blank_viewport', [f.blank ?? null, f.n ?? 0]],
    ['ws_detached_abandoned', [f.abandoned ?? null, f.n ?? 0]],
    ['trace_linked_pct', [traceLinkedPct, t.n ?? 0]],
    ['rating_up_pct', [pct(r.positive, r.n), r.n ?? 0]],
  ])
  const metrics = registry.metrics.map((m) =>
    metricRow(m, readings.get(m.id) ?? [null, 0], windowDays),
  )
  const countTier = (tier: Definition['governance_tier']) =>
    metrics.filter((m) => m.governanceTier === tier).length
  const measuredCount = metrics.filter((m) => m.baselineStatus === 'measured').length
  const hardLimitsNetReduction =
    totalHardLimitsBaseline === null ? null : WAVE0_HARD_LIMITS_BASELINE - totalHardLimitsBaseline
  const hardLimitsDelta = {
    baselineCommit: registry.baseline_commit,
    wave0Baseline: WAVE0_HARD_LIMITS_BASELINE,
    currentCount: totalHardLimitsBaseline,
    netReduction: hardLimitsNetReduction,
    reductionPct:
      hardLimitsNetReduction === null
        ? null
        : pct(hardLimitsNetReduction, WAVE0_HARD_LIMITS_BASELINE),
  }
  const ocp01Status = totalHardLimitsBaseline !== null ? ('active' as const) : ('unknown' as const)
  const waveProgress = {
    baselineCommit: registry.baseline_commit,
    registryVersion: registry.version,
    protocols: {
      ocp01HardLimits: {
        status: ocp01Status,
        currentCount: totalHardLimitsBaseline,
        wave0Baseline: WAVE0_HARD_LIMITS_BASELINE,
        netReduction: hardLimitsNetReduction,
      },
      ocp04CapabilityToken: { status: 'wired' as const },
      ocp05ArtifactSpill: { status: 'wired' as const },
      ocp08SystemEval: {
        status: 'active' as const,
        measuredMetrics: measuredCount,
        totalMetrics: metrics.length,
      },
    },
    readyProtocolCount: (ocp01Status === 'active' ? 1 : 0) + 3,
    totalTrackedProtocols: 4,
  }
  notes.push('explicitModelVerifiedPct: requested model is not proof of execution')
  if (windowDays !== 30) notes.push('30-day event baselines not comparable to 7-day counts')
  return {
    schemaVersion: 1 as const,
    generatedAt,
    windowDays: windowDays as number,
    baselineManifest: {
      commitSha,
      capturedAt: generatedAt,
      registryVersion: registry.version,
      metricCount: metrics.length,
    },
    summary: {
      measuredCount,
      b0PendingCount: metrics.length - measuredCount,
      warnCount: metrics.filter((m) => m.status === 'warn').length,
      breachCount: metrics.filter((m) => m.status === 'breach').length,
      turnCountWindow: d.n ?? 0,
      autoRecoveryRatePct,
      otherReasonCount: f.other_reason ?? 0,
      blankViewportCount: f.blank ?? 0,
      wsDetachedAbandonedCount: f.abandoned ?? 0,
    },
    metrics,
    gateHealth: {
      totalHardLimitsBaseline,
      gateRulesCount: metrics.length,
      hardGateCount: countTier('hard_gate'),
      trendGuardrailCount: countTier('trend_guardrail'),
      pureTelemetryCount: countTier('pure_telemetry'),
      sunsetRuleDays: registry.sunset_rule_days,
    },
    limitHitsTop: getTopLimitHits(),
    dataHealth: {
      traceLinkedPct,
      unknownErrorPct: pct(d.unknown_errors, d.errors),
      explicitModelVerifiedPct: null as number | null,
      notes,
    },
    hardLimitsDelta,
    waveProgress,
    hotPathCutover: {
      ocpAgentProcessesCount,
      ocpStepJournalCount,
      eventBus: getRuntimeEventBus().getStats(),
      legacyDispatchSunset: getLegacyDispatchSunsetStatus(generatedAt),
    },
  }
}
export type SystemEvalOverviewResponse = Awaited<ReturnType<typeof buildSystemEvalOverview>>
export type SystemEvalMetricRow = SystemEvalOverviewResponse['metrics'][number]
export async function buildBaselineManifest(pool: PoolReader, options: Options) {
  const { baselineManifest, schemaVersion, windowDays, metrics, summary, dataHealth, gateHealth } =
    await buildSystemEvalOverview(pool, options)
  return {
    schemaVersion,
    ...baselineManifest,
    windowDays,
    metrics,
    summary,
    dataHealth,
    gateHealth,
  }
}
export type BaselineManifest = Awaited<ReturnType<typeof buildBaselineManifest>>
