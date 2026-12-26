/**
 * Read-only Admin endpoint `GET /api/admin/rsi-cockpit/overview` (OCP-08).
 *
 * Strictly `requireAdmin` + static parameterized SQL only. Aggregates top
 * `product_friction_events` failure patterns into immutable Eval candidates,
 * reports Exam Tamper Guard invariants, exposes Pareto frontier evaluation,
 * and lists tunable `LimitRegistry` knobs. Gracefully degrades to empty arrays
 * if `product_friction_events` is absent or unavailable.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { LimitRegistry } from '@openclaude/kernel'
import { controlPlaneIdentity } from '../../admin/observabilityIdentity.js'
import { admitRequest } from '../../middleware/requestAdmission.js'
import { getPool } from '../../db/index.js'
import {
  type RsiHarborRunSummary,
  createDefaultHarborRegistry,
  getRsiHarborHistory,
  readPersistedHarborReport,
  resolveDefaultHarborArtifactDir,
  runRsiHarborTick,
} from '../../observability/rsiHarborRunner.js'
import {
  EXAM_GUARD_RULES,
  type ExamTamperRule,
  type HarborArtifactRecord,
  type RsiEvalCase,
  type RsiIncidentInput,
  type RsiParetoResult,
  type RsiTunableKnob,
  buildEvalCaseFromIncident,
  replayHarborArtifacts,
  selectParetoFrontier,
  summarizeTunableKnobs,
} from '../../observability/rsiLoopEngine.js'
import {
  type RuntimeEventBusSnapshot,
  emitRuntimeRsiEvaluated,
  getRuntimeEventBusSnapshot,
} from '../../observability/runtimeEventBus.js'
import type { CommercialHttpDeps, RequestContext } from '../handlers.js'
import { HttpError, sendJson } from '../util.js'

interface PoolReader {
  query(sql: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

export interface RsiCockpitOverviewOptions {
  windowDays?: 7 | 30
  commitSha?: string
  harborArtifacts?: readonly HarborArtifactRecord[]
  harborArtifactDir?: string
  limitRegistry?: LimitRegistry
}

export interface RsiCockpitHealthSummary {
  status: 'healthy' | 'attention' | 'degraded'
  totalFrictionEvents: number
  failedOrAbandonedCount: number
  autoRecoveryRatePct: number | null
  evalQueueCount: number
  degraded: boolean
  notes: string[]
}

export interface RsiHarborHistorySnapshot {
  latest: RsiHarborRunSummary | null
  recentRuns: readonly RsiHarborRunSummary[]
  totalRecorded: number
  artifactDir?: string
  timerBacked?: boolean
}

export interface RsiCockpitOverviewResponse {
  schemaVersion: 1
  generatedAt: string
  windowDays: 7 | 30
  commitSha: string
  health: RsiCockpitHealthSummary
  examGuard: {
    enforced: true
    status: 'armed'
    ruleCount: number
    a0TouchCount: 0
    prodIsolated: true
    rules: readonly ExamTamperRule[]
  }
  evalQueue: readonly RsiEvalCase[]
  pareto: RsiParetoResult & { source: 'harbor_artifacts' | 'no_harbor_runs' }
  tunableKnobs: readonly RsiTunableKnob[]
  eventBus?: RuntimeEventBusSnapshot
  harborHistory?: RsiHarborHistorySnapshot
}

const SQL_FRICTION_WINDOW_SUMMARY =
  "SELECT count(*) AS total_events, " +
  "count(*) FILTER (WHERE outcome IN ('failed', 'abandoned')) AS failed_or_abandoned, " +
  "count(*) FILTER (WHERE stage = 'recovery_job' AND outcome IN ('recovered', 'failed')) AS recovery_jobs, " +
  "count(*) FILTER (WHERE stage = 'recovery_job' AND outcome = 'recovered') AS recovered_jobs " +
  "FROM product_friction_events " +
  "WHERE created_at >= $1::timestamptz - $2::int * interval '24 hours' AND created_at < $1::timestamptz"

const SQL_TOP_FRICTION_PATTERNS =
  'SELECT surface, stage, code, outcome, reason, ' +
  'count(*)::int AS occurrences, round(avg(latency_ms))::int AS avg_latency_ms, ' +
  'max(created_at) AS last_seen_at ' +
  'FROM product_friction_events ' +
  "WHERE created_at >= $1::timestamptz - $2::int * interval '24 hours' " +
  "AND created_at < $1::timestamptz AND outcome IN ('failed', 'abandoned') " +
  'GROUP BY surface, stage, code, outcome, reason ' +
  'ORDER BY occurrences DESC, max(created_at) DESC LIMIT 12'

function toNonNegInt(value: unknown): number {
  const num = Number(value)
  return Number.isSafeInteger(num) && num >= 0 ? num : 0
}

function toNullableMs(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const num = Number(value)
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : null
}

function toIsoStringOrNull(value: unknown): string | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString()
  if (typeof value === 'string' && value.trim()) return value.trim()
  return null
}

function hydratePersistedHarborPareto(
  artifactDir: string,
  latest: RsiHarborRunSummary | null,
): RsiParetoResult | null {
  if (!latest || latest.dryRun || !latest.persisted) return null
  const report = readPersistedHarborReport(artifactDir, latest.artifactDigest)
  if (!report) return null
  const totalPoints =
    report.pareto.frontier.length +
    report.pareto.dominated.length +
    report.pareto.disqualified.length
  return totalPoints > 0 ? report.pareto : null
}

function parseWindowDays(req: IncomingMessage): 7 | 30 {
  if (req.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'GET required')
  const params = new URL(req.url ?? '/', 'http://localhost').searchParams.getAll('windowDays')
  const raw = params[0] ?? '7'
  if (params.length > 1 || (raw !== '7' && raw !== '30')) {
    throw new HttpError(400, 'BAD_REQUEST', 'windowDays must be 7 or 30')
  }
  return raw === '30' ? 30 : 7
}

export async function buildRsiCockpitOverview(
  pool: PoolReader,
  opts: RsiCockpitOverviewOptions = {},
): Promise<RsiCockpitOverviewResponse> {
  const windowDays = opts.windowDays === 30 ? 30 : 7
  const generatedAt = new Date().toISOString()
  const commitSha = opts.commitSha ?? controlPlaneIdentity().commit ?? 'unknown'
  const notes: string[] = []
  let degraded = false
  let totalFrictionEvents = 0
  let failedOrAbandonedCount = 0
  let autoRecoveryRatePct: number | null = null
  let evalQueue: RsiEvalCase[] = []
  let incidentInputs: RsiIncidentInput[] = []

  try {
    const [summaryRes, patternsRes] = await Promise.all([
      pool.query(SQL_FRICTION_WINDOW_SUMMARY, [generatedAt, windowDays]),
      pool.query(SQL_TOP_FRICTION_PATTERNS, [generatedAt, windowDays]),
    ])
    const s = summaryRes.rows[0] ?? {}
    totalFrictionEvents = toNonNegInt(s.total_events)
    failedOrAbandonedCount = toNonNegInt(s.failed_or_abandoned)
    const recoveryJobs = toNonNegInt(s.recovery_jobs)
    const recoveredJobs = toNonNegInt(s.recovered_jobs)
    autoRecoveryRatePct =
      recoveryJobs > 0 ? Number(((100 * recoveredJobs) / recoveryJobs).toFixed(2)) : null

    incidentInputs = patternsRes.rows.map((row) => ({
      surface: typeof row.surface === 'string' ? row.surface : 'unknown_surface',
      stage: typeof row.stage === 'string' ? row.stage : 'unknown_stage',
      code: typeof row.code === 'string' ? row.code : 'UNKNOWN_CODE',
      outcome: typeof row.outcome === 'string' ? row.outcome : 'failed',
      reason: typeof row.reason === 'string' ? row.reason : null,
      occurrences: toNonNegInt(row.occurrences) || 1,
      avgLatencyMs: toNullableMs(row.avg_latency_ms),
      lastSeenAt: toIsoStringOrNull(row.last_seen_at),
    }))
    evalQueue = incidentInputs.map((inc) => buildEvalCaseFromIncident(inc))
  } catch {
    degraded = true
    evalQueue = []
    incidentInputs = []
    notes.push('product_friction_events: unavailable (degraded empty queue)')
  }

  const knobRegistry = opts.limitRegistry ?? createDefaultHarborRegistry()
  const tunableKnobs = summarizeTunableKnobs(knobRegistry)

  const artifactDir = opts.harborArtifactDir ?? resolveDefaultHarborArtifactDir()
  const existingHistory = getRsiHarborHistory(10, { artifactDir })

  // Seed one deterministic read-only dry-run Harbor replay snapshot on cold start
  // only when neither on-disk index nor in-memory ring contains any Harbor runs.
  if (existingHistory.length === 0) {
    try {
      await runRsiHarborTick(
        {
          incidentProvider: () => incidentInputs,
          limitRegistry: knobRegistry,
        },
        { dryRun: true, candidates: opts.harborArtifacts ?? [] },
      )
    } catch {
      // Fail-safe: overview stays available even if dry-run seed degrades.
    }
  }
  const allHarborRuns =
    existingHistory.length > 0 ? existingHistory : getRsiHarborHistory(10, { artifactDir })
  const recentRuns = allHarborRuns.slice(0, 5)
  const latestRun = allHarborRuns[0] ?? null
  const harborHistory: RsiHarborHistorySnapshot = {
    latest: latestRun,
    recentRuns,
    totalRecorded: allHarborRuns.length,
    artifactDir,
    timerBacked: recentRuns.some((r) => !r.dryRun && r.persisted),
  }

  let paretoResult: RsiParetoResult
  let paretoSource: 'harbor_artifacts' | 'no_harbor_runs'
  if (opts.harborArtifacts !== undefined) {
    paretoResult = selectParetoFrontier(replayHarborArtifacts(opts.harborArtifacts))
    paretoSource = opts.harborArtifacts.length > 0 ? 'harbor_artifacts' : 'no_harbor_runs'
  } else {
    const hydrated = hydratePersistedHarborPareto(artifactDir, latestRun)
    if (hydrated) {
      paretoResult = hydrated
      paretoSource = 'harbor_artifacts'
    } else {
      paretoResult = selectParetoFrontier([])
      paretoSource = 'no_harbor_runs'
    }
  }

  const hasCritical = evalQueue.some((item) => item.severity === 'critical')
  const status: RsiCockpitHealthSummary['status'] = degraded
    ? 'degraded'
    : hasCritical || failedOrAbandonedCount > 0
      ? 'attention'
      : 'healthy'

  const hasPareto = paretoSource === 'harbor_artifacts'
  const topFrontier = paretoResult.frontier[0]
  emitRuntimeRsiEvaluated({
    candidateId: paretoResult.recommendedId ?? evalQueue[0]?.caseId ?? `rsi-overview-${commitSha}`,
    benchmarkId: hasPareto ? 'harbor_pareto' : `friction_window_${windowDays}d`,
    passed: hasPareto ? paretoResult.frontier.length > 0 : !degraded && !hasCritical,
    scoreDelta: topFrontier ? Number(topFrontier.passRate.toFixed(4)) : (autoRecoveryRatePct ?? 0),
  })

  return {
    schemaVersion: 1,
    generatedAt,
    windowDays,
    commitSha,
    health: {
      status,
      totalFrictionEvents,
      failedOrAbandonedCount,
      autoRecoveryRatePct,
      evalQueueCount: evalQueue.length,
      degraded,
      notes,
    },
    examGuard: {
      enforced: true,
      status: 'armed',
      ruleCount: EXAM_GUARD_RULES.length,
      a0TouchCount: 0,
      prodIsolated: true,
      rules: EXAM_GUARD_RULES,
    },
    evalQueue,
    pareto: {
      source: paretoSource,
      ...paretoResult,
    },
    tunableKnobs,
    eventBus: getRuntimeEventBusSnapshot(),
    harborHistory,
  }
}

export async function handleAdminRsiCockpitOverview(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest('admin-read', req, deps)
  const windowDays = parseWindowDays(req)
  sendJson(res, 200, await buildRsiCockpitOverview(getPool(), { windowDays }))
}
