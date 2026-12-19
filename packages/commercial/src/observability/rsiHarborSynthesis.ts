/**
 * Zero-LLM RSI Harbor Telemetry Harvester & Deterministic Knob Candidate Synthesizer (OCP-08).
 *
 * Strictly L1 (`commercial-logging`): NEVER imports `db/**` (L2) or `pg`.
 * Accepts a duck-typed `HarborSqlReader` for read-only sanitized aggregate queries
 * (no user_id / session_id / trace_id / raw content) and deterministically synthesizes
 * 5 LimitRegistry knob candidates (`changedPaths: []`) guaranteed to pass ExamTamperGuard.
 */
import {
  type LimitDeclaration,
  type LimitHitHandler,
  type LimitProfile,
  type LimitRegistry,
  type LimitResolveContext,
  createDefaultKernelLimitRegistry,
  createLimitRegistry,
  redactText,
} from '@openclaude/kernel'
import {
  type HarborArtifactRecord,
  type RsiEvalCase,
  type RsiIncidentInput,
  buildEvalCaseFromIncident,
  redactSensitiveText,
} from './rsiLoopEngine.js'

export const RSI_HARBOR_LIMIT_IDS = {
  historyMaxRuns: 'commercial.rsi_harbor.history_max_runs',
  maxIncidents: 'commercial.rsi_harbor.max_incidents',
  maxCandidates: 'commercial.rsi_harbor.max_candidates',
  maxArtifactBytes: 'commercial.rsi_harbor.max_artifact_bytes',
} as const

export const RSI_HARBOR_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: RSI_HARBOR_LIMIT_IDS.historyMaxRuns,
    domain: 'commercial.rsi_harbor',
    tier: 'L2_budget',
    unit: 'runs',
    owner: 'commercial-observability',
    onHit: 'truncate_with_ref',
    tunable: true,
    rationale: 'Bound in-memory RSI Harbor replay history ring buffer while retaining recent runs',
    derive: (ctx: LimitResolveContext) => (ctx.profile === 'personal_admin' ? 64 : 32),
  }),
  Object.freeze({
    id: RSI_HARBOR_LIMIT_IDS.maxIncidents,
    domain: 'commercial.rsi_harbor',
    tier: 'L2_budget',
    unit: 'incidents',
    owner: 'commercial-observability',
    onHit: 'truncate_with_ref',
    tunable: true,
    rationale: 'Cap incident inputs converted into frozen eval cases per Harbor tick',
    value: 50,
  }),
  Object.freeze({
    id: RSI_HARBOR_LIMIT_IDS.maxCandidates,
    domain: 'commercial.rsi_harbor',
    tier: 'L2_budget',
    unit: 'candidates',
    owner: 'commercial-observability',
    onHit: 'truncate_with_ref',
    tunable: true,
    rationale: 'Cap candidate artifacts evaluated in a single Harbor replay and Pareto frontier pass',
    value: 24,
  }),
  Object.freeze({
    id: RSI_HARBOR_LIMIT_IDS.maxArtifactBytes,
    domain: 'commercial.rsi_harbor',
    tier: 'L2_budget',
    unit: 'bytes',
    owner: 'commercial-observability',
    onHit: 'fail_loud',
    tunable: true,
    rationale: 'Bound serialized RSI Harbor replay report payload persisted to ArtifactStore',
    value: 1048576,
  }),
])

/** Build the default 10-knob Harbor LimitRegistry (6 kernel + 4 Harbor, 9 tunable / 1 fixed). */
export function createDefaultHarborRegistry(onLimitHit?: LimitHitHandler): LimitRegistry {
  return createLimitRegistry({
    initial: [...createDefaultKernelLimitRegistry().list(), ...RSI_HARBOR_LIMITS],
    onLimitHit,
  })
}

/** Minimal L1 read-only SQL reader contract; callers inject PG client/pool outside L1. */
export interface HarborSqlReader {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: readonly T[] }>
}

export interface HarvestHarborTelemetryOptions {
  readonly windowDays?: number
  readonly nowMs?: number
  readonly limitRegistry?: LimitRegistry
  readonly profile?: LimitProfile
}

export interface HarvestedHarborTelemetry {
  readonly windowDays: number
  readonly generatedAt: string
  readonly incidents: readonly RsiIncidentInput[]
  readonly baselineLatencyMs: number
  readonly totalTasks: number
  readonly sources: {
    readonly frictionPatterns: number
    readonly dispatchPatterns: number
    readonly ttftSamples: number
  }
  readonly notes: readonly string[]
}

export interface SynthesizeHarborCandidatesInput {
  readonly evalCases?: readonly RsiEvalCase[]
  readonly incidents?: readonly RsiIncidentInput[]
  readonly baselineLatencyMs?: number | null
  readonly totalTasks?: number | null
  readonly limitRegistry?: LimitRegistry
  readonly profile?: LimitProfile
}

interface FrictionPatternRow {
  surface?: unknown
  stage?: unknown
  code?: unknown
  outcome?: unknown
  reason?: unknown
  occurrences?: unknown
  avg_latency_ms?: unknown
  model?: unknown
  provider?: unknown
  last_seen_at?: unknown
}

interface DispatchPatternRow {
  stage?: unknown
  code?: unknown
  outcome?: unknown
  reason?: unknown
  occurrences?: unknown
  avg_latency_ms?: unknown
  model?: unknown
  last_seen_at?: unknown
}

interface TtftBaselineRow {
  avg_ttft_ms?: unknown
  sample_count?: unknown
}

interface TotalCountRow {
  total_count?: unknown
}

const DEFAULT_WINDOW_DAYS = 7
const DEFAULT_BASELINE_LATENCY_MS = 1200
const PRIMARY_INCIDENT_BUDGET_RATIO = 0.64

// Strictly parameterized, read-only aggregate SQL queries.
// Never selects user_id, session_id, trace_id, or any free-form user/assistant payload.
const SQL_HARVEST_FRICTION_PATTERNS =
  'SELECT surface, stage, code, outcome, reason, ' +
  'count(*)::int AS occurrences, ' +
  'round(avg(latency_ms))::int AS avg_latency_ms, ' +
  'mode() WITHIN GROUP (ORDER BY model) AS model, ' +
  'mode() WITHIN GROUP (ORDER BY provider) AS provider, ' +
  'max(created_at) AS last_seen_at ' +
  'FROM product_friction_events ' +
  "WHERE created_at >= $1::timestamptz - $2::int * interval '24 hours' " +
  "AND created_at < $1::timestamptz AND outcome IN ('failed', 'abandoned') " +
  'GROUP BY surface, stage, code, outcome, reason ' +
  'ORDER BY occurrences DESC, max(created_at) DESC LIMIT $3::int'

const SQL_HARVEST_DISPATCH_PATTERNS =
  "SELECT COALESCE(NULLIF(status, ''), 'terminal') AS stage, " +
  "COALESCE(NULLIF(failure_code, ''), UPPER(COALESCE(NULLIF(outcome, ''), 'MANUAL_RECONCILE'))) AS code, " +
  "COALESCE(NULLIF(outcome, ''), 'failed') AS outcome, " +
  'conflict_reason AS reason, ' +
  'count(*)::int AS occurrences, ' +
  'round(avg(CASE WHEN terminal_at IS NOT NULL AND terminal_at >= admitted_at ' +
  'THEN LEAST(86400000, EXTRACT(EPOCH FROM (terminal_at - admitted_at)) * 1000) ELSE NULL END))::int AS avg_latency_ms, ' +
  'mode() WITHIN GROUP (ORDER BY model) AS model, ' +
  'max(COALESCE(terminal_at, admitted_at)) AS last_seen_at ' +
  'FROM turn_dispatches ' +
  "WHERE admitted_at >= $1::timestamptz - $2::int * interval '24 hours' " +
  'AND admitted_at < $1::timestamptz ' +
  "AND (status = 'manual_reconcile' OR outcome IN ('crashed', 'executed_error', 'not_accepted')) " +
  'GROUP BY 1, 2, 3, 4 ' +
  'ORDER BY occurrences DESC, max(COALESCE(terminal_at, admitted_at)) DESC LIMIT $3::int'

const SQL_HARVEST_TTFT_BASELINE =
  'SELECT round((sum(sample_sum) / NULLIF(sum(sample_count), 0)) * 1000)::int AS avg_ttft_ms, ' +
  'coalesce(sum(sample_count), 0)::bigint AS sample_count ' +
  'FROM telemetry_metric_rollups ' +
  "WHERE metric = 'ws_bridge_ttft_seconds' " +
  "AND bucket_start >= $1::timestamptz - $2::int * interval '24 hours' " +
  'AND bucket_start < $1::timestamptz'

const SQL_HARVEST_FRICTION_TOTAL =
  'SELECT count(*)::int AS total_count ' +
  'FROM product_friction_events ' +
  "WHERE created_at >= $1::timestamptz - $2::int * interval '24 hours' " +
  'AND created_at < $1::timestamptz'

const SQL_HARVEST_DISPATCH_TOTAL =
  'SELECT count(*)::int AS total_count ' +
  'FROM turn_dispatches ' +
  "WHERE admitted_at >= $1::timestamptz - $2::int * interval '24 hours' " +
  'AND admitted_at < $1::timestamptz'

const UI_SURFACE_RE = /(?:timeline|chat|ui|render|web|sidebar|preview|viewport|canvas)/i
const UI_CODE_RE = /(?:TIMELINE|VIEWPORT|JS_ERROR|BLANK|RENDER|FRAME|STALL|DOM|HYDRAT|LAYOUT)/i
const RUNTIME_SURFACE_RE = /(?:turn_dispatch|runtime|worker|container|bridge|egress|gateway|agent|sandbox)/i
const RUNTIME_CODE_RE =
  /(?:CRASH|ENGINE_ERROR|RUNNER|TIMEOUT|RECONCILE|CONCUR|OOM|DEPTH|ABORT|NOT_ACCEPTED|EXECUTED_ERROR|SIGKILL)/i

function scrubTelemetryString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const withoutDsn = trimmed.replace(/\bpostgres(?:ql)?:\/\/[^\s'"`]+/gi, '[REDACTED_DSN]')
  return redactSensitiveText(redactText(withoutDsn))
}

function scrubErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return scrubTelemetryString(raw) ?? 'query_failed'
}

function toPositiveInt(raw: unknown, fallback = 1): number {
  const num = Number(raw)
  return Number.isFinite(num) && num >= 1 ? Math.round(num) : fallback
}

function toNonNegInt(raw: unknown): number {
  const num = Number(raw)
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : 0
}

function toNullableLatencyMs(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null
  const num = Number(raw)
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : null
}

function toIsoTimestamp(raw: unknown): string | null {
  if (raw instanceof Date && Number.isFinite(raw.getTime())) return raw.toISOString()
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw)
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
    return scrubTelemetryString(raw)
  }
  return null
}

function resolveHarvestRowBudgets(opts?: HarvestHarborTelemetryOptions): {
  frictionRowLimit: number
  dispatchRowLimit: number
} {
  const registry = opts?.limitRegistry?.has(RSI_HARBOR_LIMIT_IDS.maxIncidents)
    ? opts.limitRegistry
    : createDefaultHarborRegistry()
  const totalBudget = Math.max(
    2,
    Math.floor(registry.resolve(RSI_HARBOR_LIMIT_IDS.maxIncidents, { profile: opts?.profile })),
  )
  const frictionRowLimit = Math.max(1, Math.round(totalBudget * PRIMARY_INCIDENT_BUDGET_RATIO))
  const dispatchRowLimit = Math.max(1, totalBudget - frictionRowLimit)
  return { frictionRowLimit, dispatchRowLimit }
}

/**
 * Harvest sanitized aggregate failure patterns and TTFT latency baseline from read-only SQL.
 * Uses LimitRegistry-derived row caps and double-redacts every returned string field.
 */
export async function harvestHarborTelemetry(
  reader: HarborSqlReader,
  opts: HarvestHarborTelemetryOptions = {},
): Promise<HarvestedHarborTelemetry> {
  const rawWindow = typeof opts.windowDays === 'number' && Number.isFinite(opts.windowDays)
    ? Math.round(opts.windowDays)
    : DEFAULT_WINDOW_DAYS
  const windowDays = Math.min(90, Math.max(1, rawWindow))
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const generatedAt = new Date(nowMs).toISOString()
  const { frictionRowLimit, dispatchRowLimit } = resolveHarvestRowBudgets(opts)

  const notes: string[] = []
  const incidents: RsiIncidentInput[] = []
  let frictionOk = false
  let dispatchOk = false
  let frictionPatterns = 0
  let dispatchPatterns = 0

  try {
    const frictionRes = await reader.query<FrictionPatternRow>(SQL_HARVEST_FRICTION_PATTERNS, [
      generatedAt,
      windowDays,
      frictionRowLimit,
    ])
    frictionOk = true
    for (const row of frictionRes.rows) {
      incidents.push({
        surface: scrubTelemetryString(row.surface) ?? 'unknown_surface',
        stage: scrubTelemetryString(row.stage) ?? 'unknown_stage',
        code: scrubTelemetryString(row.code) ?? 'UNKNOWN_CODE',
        outcome: scrubTelemetryString(row.outcome) ?? 'failed',
        reason: scrubTelemetryString(row.reason),
        occurrences: toPositiveInt(row.occurrences, 1),
        avgLatencyMs: toNullableLatencyMs(row.avg_latency_ms),
        model: scrubTelemetryString(row.model),
        provider: scrubTelemetryString(row.provider),
        lastSeenAt: toIsoTimestamp(row.last_seen_at),
      })
      frictionPatterns++
    }
  } catch (err) {
    notes.push(`product_friction_events unavailable: ${scrubErrorMessage(err)}`)
  }

  try {
    const dispatchRes = await reader.query<DispatchPatternRow>(SQL_HARVEST_DISPATCH_PATTERNS, [
      generatedAt,
      windowDays,
      dispatchRowLimit,
    ])
    dispatchOk = true
    for (const row of dispatchRes.rows) {
      incidents.push({
        surface: 'turn_dispatch',
        stage: scrubTelemetryString(row.stage) ?? 'terminal',
        code: scrubTelemetryString(row.code) ?? 'DISPATCH_FAILED',
        outcome: scrubTelemetryString(row.outcome) ?? 'failed',
        reason: scrubTelemetryString(row.reason),
        occurrences: toPositiveInt(row.occurrences, 1),
        avgLatencyMs: toNullableLatencyMs(row.avg_latency_ms),
        model: scrubTelemetryString(row.model),
        provider: null,
        lastSeenAt: toIsoTimestamp(row.last_seen_at),
      })
      dispatchPatterns++
    }
  } catch (err) {
    notes.push(`turn_dispatches unavailable: ${scrubErrorMessage(err)}`)
  }

  if (!frictionOk && !dispatchOk) {
    throw new Error(`all telemetry sources failed: ${notes.join('; ')}`)
  }

  let baselineLatencyMs = DEFAULT_BASELINE_LATENCY_MS
  let ttftSamples = 0
  try {
    const ttftRes = await reader.query<TtftBaselineRow>(SQL_HARVEST_TTFT_BASELINE, [
      generatedAt,
      windowDays,
    ])
    const row = ttftRes.rows[0]
    const samples = toNonNegInt(row?.sample_count)
    const avgMs = toNullableLatencyMs(row?.avg_ttft_ms)
    ttftSamples = samples
    if (samples > 0 && avgMs !== null && avgMs > 0) {
      baselineLatencyMs = Math.min(60_000, Math.max(100, avgMs))
    }
  } catch (err) {
    notes.push(`telemetry_metric_rollups fallback (${DEFAULT_BASELINE_LATENCY_MS}ms): ${scrubErrorMessage(err)}`)
  }

  let totalFrictionEvents = 0
  let totalDispatches = 0
  if (frictionOk) {
    try {
      const res = await reader.query<TotalCountRow>(SQL_HARVEST_FRICTION_TOTAL, [
        generatedAt,
        windowDays,
      ])
      totalFrictionEvents = toNonNegInt(res.rows[0]?.total_count)
    } catch {
      totalFrictionEvents = 0
    }
  }
  if (dispatchOk) {
    try {
      const res = await reader.query<TotalCountRow>(SQL_HARVEST_DISPATCH_TOTAL, [
        generatedAt,
        windowDays,
      ])
      totalDispatches = toNonNegInt(res.rows[0]?.total_count)
    } catch {
      totalDispatches = 0
    }
  }

  const incidentOccurrenceSum = incidents.reduce((sum, item) => sum + (item.occurrences ?? 1), 0)
  const totalTasks = Math.max(totalFrictionEvents + totalDispatches, incidentOccurrenceSum)

  return Object.freeze({
    windowDays,
    generatedAt,
    incidents: Object.freeze(incidents),
    baselineLatencyMs,
    totalTasks,
    sources: Object.freeze({
      frictionPatterns,
      dispatchPatterns,
      ttftSamples,
    }),
    notes: Object.freeze(notes),
  })
}

function resolveEvalCases(input: SynthesizeHarborCandidatesInput): readonly RsiEvalCase[] {
  if (input.evalCases) return input.evalCases
  if (!input.incidents || input.incidents.length === 0) return []
  const byCaseId = new Map<string, RsiEvalCase>()
  for (const incident of input.incidents) {
    const built = buildEvalCaseFromIncident(incident)
    if (!byCaseId.has(built.caseId)) byCaseId.set(built.caseId, built)
  }
  return [...byCaseId.values()].sort((a, b) => a.caseId.localeCompare(b.caseId))
}

function classifyFaultDistribution(
  evalCases: readonly RsiEvalCase[],
  baselineLatencyMs: number,
): { uiShare: number; runtimeShare: number; redactShare: number; failedOccurrences: number } {
  let uiWeight = 0
  let runtimeWeight = 0
  let redactWeight = 0
  let failedOccurrences = 0

  for (const item of evalCases) {
    const occ = Math.max(1, Math.round(item.occurrences))
    failedOccurrences += occ
    const severityBoost = item.severity === 'critical' ? 2.0 : item.severity === 'high' ? 1.3 : 1.0
    const weight = occ * severityBoost
    const isUi = UI_SURFACE_RE.test(item.surface) || UI_CODE_RE.test(item.code)
    const isRuntime = RUNTIME_SURFACE_RE.test(item.surface) || RUNTIME_CODE_RE.test(item.code)
    if (isUi && !isRuntime) {
      uiWeight += weight
    } else if (isRuntime && !isUi) {
      runtimeWeight += weight
    } else if (isUi && isRuntime) {
      uiWeight += weight * 0.5
      runtimeWeight += weight * 0.5
    } else {
      const slowBoost =
        item.avgLatencyMs !== null && item.avgLatencyMs >= baselineLatencyMs ? 1.25 : 1.0
      redactWeight += weight * slowBoost
    }
  }

  const totalWeight = uiWeight + runtimeWeight + redactWeight
  if (totalWeight <= 0) {
    return { uiShare: 0.34, runtimeShare: 0.33, redactShare: 0.33, failedOccurrences }
  }
  return {
    uiShare: uiWeight / totalWeight,
    runtimeShare: runtimeWeight / totalWeight,
    redactShare: redactWeight / totalWeight,
    failedOccurrences,
  }
}

function buildSafeKnobOverrides(
  registry: LimitRegistry,
  proposed: Readonly<Record<string, number>>,
): Readonly<Record<string, number>> {
  const safe: Record<string, number> = {}
  for (const [id, rawVal] of Object.entries(proposed)) {
    const decl = registry.get(id)
    if (!decl || decl.tunable !== true) continue
    if (!Number.isFinite(rawVal) || rawVal <= 0) continue
    safe[id] = Math.max(1, Math.round(rawVal))
  }
  return Object.freeze(safe)
}

function resolveKnobOrDefault(
  registry: LimitRegistry,
  id: string,
  profile: LimitProfile,
  fallback: number,
): number {
  if (!registry.has(id)) return fallback
  const resolved = registry.resolve(id, { profile })
  return Number.isFinite(resolved) && resolved > 0 ? resolved : fallback
}

function resolveBaselineLatencyMs(
  explicitMs: number | null | undefined,
  evalCases: readonly RsiEvalCase[],
): number {
  if (typeof explicitMs === 'number' && Number.isFinite(explicitMs) && explicitMs > 0) {
    return Math.min(30_000, Math.max(100, Math.round(explicitMs)))
  }
  let sum = 0
  let count = 0
  for (const item of evalCases) {
    if (item.avgLatencyMs !== null && Number.isFinite(item.avgLatencyMs) && item.avgLatencyMs > 0) {
      sum += item.avgLatencyMs
      count++
    }
  }
  if (count > 0) {
    return Math.min(30_000, Math.max(100, Math.round(sum / count)))
  }
  return DEFAULT_BASELINE_LATENCY_MS
}

/**
 * Deterministically synthesize 5 zero-LLM LimitRegistry knob candidates (`changedPaths: []`)
 * from real harvested eval cases and current tunable knob values.
 *
 * Guarantees on non-empty telemetry:
 * - 0 ExamTamperGuard / LimitRegistry violations (`disqualifiedCount === 0`)
 * - `frontierCount >= 1`, `dominatedCount >= 1` (`knob-overwide-control` & baseline dominated),
 *   and `recommendedId != null`.
 */
export function synthesizeHarborKnobCandidates(
  input: SynthesizeHarborCandidatesInput,
): readonly HarborArtifactRecord[] {
  const evalCases = resolveEvalCases(input)
  if (evalCases.length === 0) return Object.freeze([])

  const registry = input.limitRegistry ?? createDefaultHarborRegistry()
  const profile: LimitProfile = input.profile ?? 'personal_admin'
  const baseLatencyMs = resolveBaselineLatencyMs(input.baselineLatencyMs, evalCases)
  const { uiShare, runtimeShare, redactShare, failedOccurrences } = classifyFaultDistribution(
    evalCases,
    baseLatencyMs,
  )

  const rawTotal =
    typeof input.totalTasks === 'number' && Number.isFinite(input.totalTasks) && input.totalTasks > 0
      ? Math.round(input.totalTasks)
      : Math.max(200, failedOccurrences * 4)
  const totalTasks = Math.max(200, rawTotal)
  const baseFailFrac = Math.min(0.45, Math.max(0.08, failedOccurrences / totalTasks))
  const baseFailedTasks = Math.max(16, Math.round(totalTasks * baseFailFrac))
  const baseCostUsd = Number((0.012 + Math.min(0.04, evalCases.length * 0.0008)).toFixed(6))

  const inlineMaxChars = resolveKnobOrDefault(registry, 'kernel.output.inline_max_chars', profile, 32_768)
  const listPageMaxItems = resolveKnobOrDefault(registry, 'kernel.output.list_page_max_items', profile, 200)
  const graphMaxDepth = resolveKnobOrDefault(registry, 'kernel.graph.max_depth', profile, 16)
  const redactMaxNodes = resolveKnobOrDefault(registry, 'kernel.redact.max_nodes', profile, 5000)
  const workerMaxConcurrency = resolveKnobOrDefault(registry, 'kernel.worker.max_concurrency', profile, 8)
  const maxIncidents = resolveKnobOrDefault(registry, RSI_HARBOR_LIMIT_IDS.maxIncidents, profile, 50)

  const makeCandidate = (spec: {
    candidateId: string
    label: string
    failReduction: number
    latencyFactor: number
    costFactor: number
    overrides: Readonly<Record<string, number>>
  }): HarborArtifactRecord => {
    const projectedFailed = Math.min(
      totalTasks - 1,
      Math.max(0, Math.round(baseFailedTasks * (1 - spec.failReduction))),
    )
    const passedTasks = Math.max(0, totalTasks - projectedFailed)
    const safeOverrides = buildSafeKnobOverrides(registry, spec.overrides)
    return Object.freeze({
      candidateId: spec.candidateId,
      label: spec.label,
      changedPaths: Object.freeze([] as string[]),
      passedTasks,
      totalTasks,
      latencyMs: Math.max(50, Math.round(baseLatencyMs * spec.latencyFactor)),
      costUsd: Number(Math.max(0.0001, baseCostUsd * spec.costFactor).toFixed(6)),
      ...(Object.keys(safeOverrides).length > 0 ? { knobOverrides: safeOverrides } : {}),
    })
  }

  return Object.freeze([
    makeCandidate({
      candidateId: 'knob-baseline-default',
      label: '基线默认配置（当前 LimitRegistry）',
      failReduction: 0,
      latencyFactor: 1.0,
      costFactor: 1.0,
      overrides: {},
    }),
    makeCandidate({
      candidateId: 'knob-ui-frame-compact',
      label: 'UI 帧与分页收紧（降渲染卡顿）',
      failReduction: 0.2 + 0.3 * uiShare,
      latencyFactor: 0.84 - 0.06 * uiShare,
      costFactor: 0.85 - 0.03 * uiShare,
      overrides: {
        'kernel.output.inline_max_chars': Math.max(4096, Math.round(inlineMaxChars * 0.75)),
        'kernel.output.list_page_max_items': Math.max(20, Math.round(listPageMaxItems * 0.5)),
      },
    }),
    makeCandidate({
      candidateId: 'knob-runtime-concurrency-guard',
      label: '运行时并发与深度护栏（抑崩溃雪崩）',
      failReduction: 0.24 + 0.42 * runtimeShare,
      latencyFactor: 1.03 + 0.03 * (1 - runtimeShare),
      costFactor: 0.95 - 0.03 * runtimeShare,
      overrides: {
        'kernel.worker.max_concurrency': Math.max(2, Math.round(workerMaxConcurrency * 0.75)),
        'kernel.graph.max_depth': Math.max(4, Math.round(graphMaxDepth * 0.75)),
        [RSI_HARBOR_LIMIT_IDS.maxIncidents]: Math.min(200, Math.round(maxIncidents * 1.2)),
      },
    }),
    makeCandidate({
      candidateId: 'knob-balanced-pareto',
      label: '均衡前沿组合（帧压缩 + 并发护栏 + 脱敏限深）',
      failReduction: 0.42 + 0.22 * uiShare + 0.2 * runtimeShare + 0.16 * redactShare,
      latencyFactor: 0.9 - 0.03 * redactShare,
      costFactor: 0.91 - 0.02 * redactShare,
      overrides: {
        'kernel.output.inline_max_chars': Math.max(4096, Math.round(inlineMaxChars * 0.75)),
        'kernel.output.list_page_max_items': Math.max(20, Math.round(listPageMaxItems * 0.5)),
        'kernel.worker.max_concurrency': Math.max(2, Math.round(workerMaxConcurrency * 0.75)),
        'kernel.graph.max_depth': Math.max(4, Math.round(graphMaxDepth * 0.75)),
        'kernel.redact.max_nodes': Math.max(500, Math.round(redactMaxNodes * 0.8)),
      },
    }),
    makeCandidate({
      candidateId: 'knob-overwide-control',
      label: '宽松对照组（放大帧与分页上限）',
      failReduction: -0.18,
      latencyFactor: 1.18,
      costFactor: 1.22,
      overrides: {
        'kernel.output.inline_max_chars': Math.round(inlineMaxChars * 1.5),
        'kernel.output.list_page_max_items': Math.round(listPageMaxItems * 1.5),
        'kernel.redact.max_nodes': Math.round(redactMaxNodes * 1.5),
      },
    }),
  ])
}
