/**
 * Background Zero-LLM RSI Harbor Replay Runner & ArtifactStore Bridge (OCP-08 / Track D).
 *
 * Pure deterministic loop: collect sanitized incidents -> freeze eval suite ->
 * fail-closed Exam Tamper Guard & LimitRegistry knob check -> 3D Pareto frontier ->
 * double-redacted ArtifactStore persistence -> LimitRegistry-bounded run history.
 */
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import {
  type LimitHitHandler,
  type LimitProfile,
  type LimitRegistry,
  buildBoundedSlice,
  redactText,
  sha256Hex,
} from '@openclaude/kernel'
import { ArtifactDigest } from '@openclaude/protocol/ocp'
import { type ArtifactStore, createArtifactStore } from '@openclaude/storage'
import {
  RSI_HARBOR_LIMIT_IDS,
  RSI_HARBOR_LIMITS,
  createDefaultHarborRegistry,
  synthesizeHarborKnobCandidates,
} from './rsiHarborSynthesis.js'
import {
  EXAM_GUARD_RULES,
  type ExamTamperRule,
  type ExamTamperViolation,
  type HarborArtifactRecord,
  type RsiEvalCase,
  type RsiIncidentInput,
  type RsiParetoPoint,
  type RsiParetoResult,
  type RsiTunableKnob,
  buildEvalCaseFromIncident,
  evaluateExamTamperGuard,
  redactSensitiveText,
  replayHarborArtifacts,
  selectParetoFrontier,
  summarizeTunableKnobs,
} from './rsiLoopEngine.js'

export { RSI_HARBOR_LIMIT_IDS, RSI_HARBOR_LIMITS, createDefaultHarborRegistry }

export interface RsiHarborRejection {
  readonly candidateId: string
  readonly violations: readonly ExamTamperViolation[]
}

export interface RsiHarborReplayReport {
  readonly schemaVersion: 1
  readonly runId: string
  readonly generatedAt: string
  readonly dryRun: boolean
  readonly evalSuiteHash: string
  readonly evalCases: readonly RsiEvalCase[]
  readonly examGuard: {
    readonly enforced: true
    readonly ruleCount: number
    readonly checkedCandidates: number
    readonly rejectedCount: number
    readonly rules: readonly ExamTamperRule[]
    readonly rejections: readonly RsiHarborRejection[]
  }
  readonly pareto: RsiParetoResult
  readonly tunableKnobs: readonly RsiTunableKnob[]
  readonly degraded: boolean
  readonly notes: readonly string[]
}

export interface RsiHarborRunSummary {
  readonly runId: string
  readonly executedAt: string
  readonly dryRun: boolean
  readonly persisted: boolean
  readonly deduplicated: boolean
  readonly artifactDigest: ArtifactDigest
  readonly artifactBytes: number
  readonly evalCaseCount: number
  readonly evalSuiteHash: string
  readonly candidateCount: number
  readonly frontierCount: number
  readonly dominatedCount: number
  readonly disqualifiedCount: number
  readonly recommendedId: string | null
  readonly tamperViolationCount: number
  readonly tunableKnobCount: number
  readonly degraded: boolean
}

export interface RsiHarborRunnerDeps {
  readonly incidentProvider?: () => Promise<readonly RsiIncidentInput[]> | readonly RsiIncidentInput[]
  readonly artifactStore?: ArtifactStore
  readonly artifactDir?: string
  readonly limitRegistry?: LimitRegistry
  readonly onLimitHit?: LimitHitHandler
  readonly now?: () => string
}

export interface RsiHarborTickOptions {
  readonly candidates?: readonly HarborArtifactRecord[]
  readonly dryRun?: boolean
  readonly profile?: LimitProfile
  readonly runId?: string
  readonly baselineLatencyMs?: number | null
  readonly totalTasks?: number | null
  readonly notes?: readonly string[]
}

export interface RsiHarborTickResult {
  readonly summary: RsiHarborRunSummary
  readonly report: RsiHarborReplayReport
  readonly artifactDigest: ArtifactDigest
  readonly persisted: boolean
  readonly deduplicated: boolean
  readonly artifactBytes: number
}

const HARBOR_RUNS_INDEX_FILENAME = 'harbor-runs-index.json'
const historyRing: RsiHarborRunSummary[] = []

/** Lazily resolve default Harbor artifact & index directory from env or fallback. */
export function resolveDefaultHarborArtifactDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return env.OC_RSI_HARBOR_ARTIFACT_DIR?.trim() || '/opt/openclaude/var/rsi-harbor'
}

function isValidHarborRunSummary(raw: unknown): raw is RsiHarborRunSummary {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const r = raw as Record<string, unknown>
  return (
    typeof r.runId === 'string' &&
    r.runId.length > 0 &&
    typeof r.executedAt === 'string' &&
    r.executedAt.length > 0 &&
    typeof r.dryRun === 'boolean' &&
    typeof r.persisted === 'boolean' &&
    typeof r.artifactDigest === 'string' &&
    typeof r.evalCaseCount === 'number'
  )
}

function compareHarborRunsDesc(a: RsiHarborRunSummary, b: RsiHarborRunSummary): number {
  const ta = Date.parse(a.executedAt)
  const tb = Date.parse(b.executedAt)
  if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta
  return b.executedAt.localeCompare(a.executedAt)
}

function sliceHarborLimit<T>(items: readonly T[], limit?: number): T[] {
  if (limit === undefined) return [...items]
  return items.slice(0, Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0)
}

function mergeHarborRunHistories(
  persisted: readonly RsiHarborRunSummary[],
  inMemory: readonly RsiHarborRunSummary[],
  limit?: number,
): RsiHarborRunSummary[] {
  const byRunId = new Map<string, RsiHarborRunSummary>()
  for (const run of persisted) {
    if (!byRunId.has(run.runId)) byRunId.set(run.runId, run)
  }
  for (const run of inMemory) {
    if (!byRunId.has(run.runId)) byRunId.set(run.runId, run)
  }
  return sliceHarborLimit([...byRunId.values()].sort(compareHarborRunsDesc), limit)
}

/** Fail-safe read of persisted Harbor run summaries from `harbor-runs-index.json`. */
export function readPersistedRsiHarborHistory(artifactDir: string, limit?: number): RsiHarborRunSummary[] {
  const trimmedDir = artifactDir.trim()
  if (!trimmedDir) return []
  try {
    const raw = readFileSync(path.join(trimmedDir, HARBOR_RUNS_INDEX_FILENAME), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { runs?: unknown }).runs)
        ? (parsed as { runs: unknown[] }).runs
        : null
    if (!rawList) return []
    return mergeHarborRunHistories(rawList.filter(isValidHarborRunSummary), [], limit)
  } catch {
    return []
  }
}

function persistRunSummaryToDiskIndex(
  summary: RsiHarborRunSummary,
  artifactDir: string,
  registry: LimitRegistry,
  profile: LimitProfile | undefined,
): void {
  mkdirSync(artifactDir, { recursive: true })
  const existing = readPersistedRsiHarborHistory(artifactDir)
  const merged = mergeHarborRunHistories([summary, ...existing], [])
  const decision = registry.enforce(RSI_HARBOR_LIMIT_IDS.historyMaxRuns, merged.length, { profile })
  const cap = Math.max(1, Math.floor(decision.cap))
  const bounded = merged.slice(0, cap)
  const indexPath = path.join(artifactDir, HARBOR_RUNS_INDEX_FILENAME)
  const tmpPath = path.join(
    artifactDir,
    `.${HARBOR_RUNS_INDEX_FILENAME}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`,
  )
  try {
    writeFileSync(tmpPath, `${JSON.stringify({ schemaVersion: 1, runs: bounded }, null, 2)}
`, 'utf8')
    renameSync(tmpPath, indexPath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore temp file cleanup error
    }
    throw err
  }
}

function isValidPersistedKnobOverrides(raw: unknown): raw is Readonly<Record<string, number>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  for (const val of Object.values(raw as Record<string, unknown>)) {
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return false
  }
  return true
}

function isValidPersistedParetoPoint(raw: unknown): raw is RsiParetoPoint {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const p = raw as Record<string, unknown>
  return (
    typeof p.candidateId === 'string' &&
    p.candidateId.length > 0 &&
    typeof p.label === 'string' &&
    typeof p.passRate === 'number' &&
    Number.isFinite(p.passRate) &&
    typeof p.latencyMs === 'number' &&
    Number.isFinite(p.latencyMs) &&
    typeof p.costUsd === 'number' &&
    Number.isFinite(p.costUsd) &&
    (p.status === 'frontier' || p.status === 'dominated' || p.status === 'disqualified') &&
    (p.dominatedBy === null || typeof p.dominatedBy === 'string') &&
    (p.disqualificationReason === null || typeof p.disqualificationReason === 'string') &&
    isValidPersistedKnobOverrides(p.knobOverrides)
  )
}

function normalizePersistedPareto(raw: unknown): RsiParetoResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const p = raw as Record<string, unknown>
  if (!Array.isArray(p.frontier) || !Array.isArray(p.dominated) || !Array.isArray(p.disqualified)) {
    return null
  }
  if (p.recommendedId !== null && typeof p.recommendedId !== 'string') return null
  if (
    !p.frontier.every(isValidPersistedParetoPoint) ||
    !p.dominated.every(isValidPersistedParetoPoint) ||
    !p.disqualified.every(isValidPersistedParetoPoint)
  ) {
    return null
  }
  return Object.freeze({
    frontier: Object.freeze(p.frontier.map(sanitizeParetoPoint)),
    dominated: Object.freeze(p.dominated.map(sanitizeParetoPoint)),
    disqualified: Object.freeze(p.disqualified.map(sanitizeParetoPoint)),
    recommendedId: p.recommendedId ? scrubFreeText(p.recommendedId) : null,
  })
}

const HARBOR_DIGEST_RE = /^sha256:([a-f0-9]{64})$/

/**
 * Safely read and validate a persisted Harbor replay report from ArtifactStore on disk.
 * Enforces strict digest syntax, path-traversal / symlink-escape guards, LimitRegistry
 * maxArtifactBytes bound, SHA-256 content integrity, and structural report validation.
 */
export function readPersistedHarborReport(
  artifactDir: string,
  digest: string,
): RsiHarborReplayReport | null {
  if (typeof artifactDir !== 'string' || typeof digest !== 'string') return null
  const trimmedDir = artifactDir.trim()
  if (!trimmedDir || trimmedDir.includes('\0') || digest.includes('\0')) return null
  const match = HARBOR_DIGEST_RE.exec(digest.trim())
  if (!match) return null
  const hex = match[1]!

  try {
    const rootDir = path.resolve(trimmedDir)
    const candidatePath = path.resolve(rootDir, hex.slice(0, 2), hex)
    const rel = path.relative(rootDir, candidatePath)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null

    const stat = lstatSync(candidatePath)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    const maxBytes = createDefaultHarborRegistry().resolve(RSI_HARBOR_LIMIT_IDS.maxArtifactBytes)
    if (stat.size <= 0 || stat.size > maxBytes) return null

    const realRoot = realpathSync(rootDir)
    const realFile = realpathSync(candidatePath)
    if (!realFile.startsWith(`${realRoot}${path.sep}`)) return null

    const raw = readFileSync(realFile, 'utf8')
    if (sha256Hex(raw) !== hex) return null

    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rec = parsed as Partial<RsiHarborReplayReport>
    if (
      rec.schemaVersion !== 1 ||
      typeof rec.runId !== 'string' ||
      !rec.runId.trim() ||
      typeof rec.generatedAt !== 'string' ||
      !rec.generatedAt.trim() ||
      typeof rec.dryRun !== 'boolean' ||
      typeof rec.evalSuiteHash !== 'string' ||
      !Array.isArray(rec.evalCases) ||
      !Array.isArray(rec.tunableKnobs) ||
      !rec.examGuard ||
      typeof rec.examGuard !== 'object' ||
      Array.isArray(rec.examGuard)
    ) {
      return null
    }
    const pareto = normalizePersistedPareto(rec.pareto)
    if (!pareto) return null

    const examGuardObj = rec.examGuard
    return Object.freeze({
      schemaVersion: 1 as const,
      runId: rec.runId,
      generatedAt: rec.generatedAt,
      dryRun: rec.dryRun,
      evalSuiteHash: rec.evalSuiteHash,
      evalCases: Object.freeze([...rec.evalCases]),
      examGuard: Object.freeze({
        enforced: true as const,
        ruleCount: typeof examGuardObj.ruleCount === 'number' ? examGuardObj.ruleCount : EXAM_GUARD_RULES.length,
        checkedCandidates: typeof examGuardObj.checkedCandidates === 'number' ? examGuardObj.checkedCandidates : 0,
        rejectedCount: typeof examGuardObj.rejectedCount === 'number' ? examGuardObj.rejectedCount : 0,
        rules: Array.isArray(examGuardObj.rules) ? Object.freeze([...examGuardObj.rules]) : EXAM_GUARD_RULES,
        rejections: Array.isArray(examGuardObj.rejections) ? Object.freeze([...examGuardObj.rejections]) : Object.freeze([]),
      }),
      pareto,
      tunableKnobs: Object.freeze([...rec.tunableKnobs]),
      degraded: rec.degraded === true,
      notes: Array.isArray(rec.notes)
        ? Object.freeze(rec.notes.filter((n): n is string => typeof n === 'string'))
        : Object.freeze([]),
    })
  } catch {
    /* fail-safe on missing, unreadable, tampered, or malformed report artifact */
    return null
  }
}

function resolveAuthority(id: string, caller: LimitRegistry | undefined, fallback: LimitRegistry): LimitRegistry {
  return caller?.has(id) ? caller : fallback
}

function scrubFreeText(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  return redactSensitiveText(redactText(raw))
}

function scrubRepoPath(raw: string): string {
  return redactText(raw)
    .replace(/\/(?:home|Users)\/[^\s/"']+/g, '/[REDACTED_HOME]')
    .replace(/[\r\n\0]+/g, ' ')
    .slice(0, 240)
}

function validDigestOrNull(raw: string | null | undefined): string | null {
  return typeof raw === 'string' && /^sha256:[a-f0-9]{64}$/.test(raw) ? raw : null
}

function sanitizeIncidentInput(input: RsiIncidentInput): RsiIncidentInput {
  const cleanTrace = input.traceId ? redactText(input.traceId) : null
  const safeTrace =
    cleanTrace && !cleanTrace.includes('<redacted') && !cleanTrace.includes('[REDACTED') ? cleanTrace : null
  return {
    surface: scrubFreeText(input.surface) ?? 'unknown_surface',
    stage: scrubFreeText(input.stage) ?? 'unknown_stage',
    code: scrubFreeText(input.code) ?? 'UNKNOWN_CODE',
    outcome: scrubFreeText(input.outcome) ?? 'failed',
    reason: scrubFreeText(input.reason),
    occurrences: input.occurrences,
    avgLatencyMs: input.avgLatencyMs,
    model: scrubFreeText(input.model),
    provider: scrubFreeText(input.provider),
    traceId: safeTrace,
    sessionId: null,
    sampleSnippet: input.sampleSnippet ? redactText(input.sampleSnippet) : null,
    lastSeenAt: typeof input.lastSeenAt === 'string' ? scrubFreeText(input.lastSeenAt) : null,
  }
}

function buildFrozenEvalSuite(incidents: readonly RsiIncidentInput[]): {
  evalCases: readonly RsiEvalCase[]
  evalSuiteHash: string
} {
  const byCaseId = new Map<string, RsiEvalCase>()
  for (const raw of incidents) {
    const built = buildEvalCaseFromIncident(sanitizeIncidentInput(raw))
    if (!byCaseId.has(built.caseId)) byCaseId.set(built.caseId, built)
  }
  const sorted = [...byCaseId.values()].sort((a, b) => a.caseId.localeCompare(b.caseId))
  return { evalCases: Object.freeze(sorted), evalSuiteHash: sha256Hex(sorted.map((c) => c.frozenHash).join('|')) }
}

function validateAndFilterKnobOverrides(
  knobOverrides: Readonly<Record<string, unknown>> | undefined,
  knobRegistry: LimitRegistry,
): { violations: readonly ExamTamperViolation[]; safeOverrides: Readonly<Record<string, number>> } {
  if (!knobOverrides || typeof knobOverrides !== 'object' || Array.isArray(knobOverrides)) {
    return { violations: [], safeOverrides: Object.freeze({}) }
  }
  const violations: ExamTamperViolation[] = []
  const safeOverrides: Record<string, number> = {}
  for (const [knobId, val] of Object.entries(knobOverrides)) {
    const safeId = scrubFreeText(knobId) ?? 'unknown_knob'
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
      violations.push(Object.freeze({
        path: `knob:${safeId}`, ruleId: 'exam-invalid-knob-value', category: 'a0_protected',
        reason: `Candidate knob "${safeId}" must be a finite non-negative number`,
      }))
    } else if (!knobRegistry.has(knobId)) {
      violations.push(Object.freeze({
        path: `knob:${safeId}`, ruleId: 'exam-unregistered-knob', category: 'a0_protected',
        reason: `Candidate attempted to override unregistered LimitRegistry knob "${safeId}"`,
      }))
    } else if (knobRegistry.get(knobId)?.tunable !== true) {
      violations.push(Object.freeze({
        path: `knob:${safeId}`, ruleId: 'exam-non-tunable-limit', category: 'a0_protected',
        reason: `Candidate attempted to override non-tunable LimitRegistry guard "${safeId}"`,
      }))
    } else {
      safeOverrides[knobId] = val
    }
  }
  return { violations, safeOverrides: Object.freeze(safeOverrides) }
}

function sanitizeCandidateInput(
  raw: HarborArtifactRecord,
  safeOverrides: Readonly<Record<string, number>>,
): HarborArtifactRecord {
  const safeId = scrubFreeText(raw.candidateId) ?? 'candidate_unknown'
  const safeLabel = raw.label !== undefined ? (scrubFreeText(raw.label) ?? safeId) : undefined
  return {
    candidateId: safeId,
    ...(safeLabel !== undefined ? { label: safeLabel } : {}),
    // Preserve raw untruncated changedPaths so ExamTamperGuard evaluates exact paths before report scrubbing.
    ...(Array.isArray(raw.changedPaths) ? { changedPaths: raw.changedPaths } : {}),
    passedTasks: raw.passedTasks,
    totalTasks: raw.totalTasks,
    latencyMs: raw.latencyMs,
    costUsd: raw.costUsd,
    artifactDigest: validDigestOrNull(raw.artifactDigest),
    ...(Object.keys(safeOverrides).length > 0 ? { knobOverrides: safeOverrides } : {}),
  }
}

function sanitizeParetoPoint(point: RsiParetoPoint): RsiParetoPoint {
  return Object.freeze({
    candidateId: scrubFreeText(point.candidateId) ?? 'candidate_unknown',
    label: scrubFreeText(point.label) ?? 'candidate_unknown',
    passRate: point.passRate,
    latencyMs: point.latencyMs,
    costUsd: point.costUsd,
    status: point.status,
    dominatedBy: point.dominatedBy ? scrubFreeText(point.dominatedBy) : null,
    disqualificationReason: point.disqualificationReason ? scrubFreeText(point.disqualificationReason) : null,
    artifactDigest: validDigestOrNull(point.artifactDigest),
    knobOverrides: Object.freeze({ ...point.knobOverrides }),
  })
}

function auditAndEvaluateCandidates(
  rawCandidates: readonly HarborArtifactRecord[],
  knobRegistry: LimitRegistry,
  degraded: boolean,
): { rejections: readonly RsiHarborRejection[]; pareto: RsiParetoResult; candidateIds: readonly string[] } {
  const rejections: RsiHarborRejection[] = []
  const knobReasonById = new Map<string, string>()
  const prepared: HarborArtifactRecord[] = []

  for (const raw of rawCandidates) {
    const { violations: knobViolations, safeOverrides } = validateAndFilterKnobOverrides(
      raw.knobOverrides as Readonly<Record<string, unknown>> | undefined,
      knobRegistry,
    )
    const cand = sanitizeCandidateInput(raw, knobViolations.length > 0 ? Object.freeze({}) : safeOverrides)
    prepared.push(cand)
    const pathReport = cand.changedPaths ? evaluateExamTamperGuard(cand.changedPaths) : null
    const combined = [
      ...(pathReport?.violations ?? []).map((v) =>
        Object.freeze({
          path: scrubRepoPath(v.path),
          ruleId: v.ruleId,
          category: v.category,
          reason: scrubFreeText(v.reason) ?? v.ruleId,
        }),
      ),
      ...knobViolations,
    ]
    if (combined.length > 0) {
      rejections.push(Object.freeze({ candidateId: cand.candidateId, violations: Object.freeze(combined) }))
      if (knobViolations.length > 0 && pathReport?.ok !== false) {
        knobReasonById.set(cand.candidateId, knobViolations[0]!.ruleId)
      }
    }
  }

  const replayed = replayHarborArtifacts(prepared).map((c) =>
    knobReasonById.has(c.candidateId) ? { ...c, tamperSafe: false } : c,
  )
  const rawPareto = selectParetoFrontier(replayed)
  const pareto: RsiParetoResult = Object.freeze({
    frontier: Object.freeze(rawPareto.frontier.map(sanitizeParetoPoint)),
    dominated: Object.freeze(rawPareto.dominated.map(sanitizeParetoPoint)),
    disqualified: Object.freeze(
      rawPareto.disqualified.map((pt) => {
        const sanitized = sanitizeParetoPoint(pt)
        const knobReason = knobReasonById.get(pt.candidateId)
        return knobReason ? Object.freeze({ ...sanitized, disqualificationReason: knobReason }) : sanitized
      }),
    ),
    recommendedId: degraded ? null : rawPareto.recommendedId,
  })
  return { rejections: Object.freeze(rejections), pareto, candidateIds: prepared.map((c) => c.candidateId) }
}

async function persistReportArtifact(
  report: RsiHarborReplayReport,
  deps: RsiHarborRunnerDeps,
  bytesAuthority: LimitRegistry,
  profile: LimitProfile | undefined,
): Promise<{ artifactDigest: ArtifactDigest; persisted: boolean; deduplicated: boolean; artifactBytes: number }> {
  const serialized = `${JSON.stringify(report, null, 2)}\n`
  const payloadBytes = Buffer.byteLength(serialized)
  const bytesDecision = bytesAuthority.enforce(RSI_HARBOR_LIMIT_IDS.maxArtifactBytes, payloadBytes, { profile })
  if (bytesDecision.exceeded) {
    throw new RangeError(`${RSI_HARBOR_LIMIT_IDS.maxArtifactBytes}: ${payloadBytes} bytes exceeds ${bytesDecision.cap}`)
  }
  const computedDigest = ArtifactDigest(`sha256:${sha256Hex(serialized)}`)
  if (report.dryRun || (!deps.artifactStore && !deps.artifactDir)) {
    return { artifactDigest: computedDigest, persisted: false, deduplicated: false, artifactBytes: payloadBytes }
  }
  const store =
    deps.artifactStore ??
    createArtifactStore({ rootDir: deps.artifactDir!, limits: { maxArtifactBytes: Math.floor(bytesDecision.cap) } })
  const putRes = await store.put(serialized, {
    kind: 'rsi_harbor_replay_report',
    schemaVersion: 1,
    runId: report.runId,
    evalSuiteHash: report.evalSuiteHash,
    recommendedId: report.pareto.recommendedId,
  })
  return { artifactDigest: putRes.digest, persisted: true, deduplicated: putRes.deduplicated, artifactBytes: putRes.bytes }
}

function recordRunInBoundedHistory(
  summary: RsiHarborRunSummary,
  registry: LimitRegistry,
  profile: LimitProfile | undefined,
): void {
  const decision = registry.enforce(RSI_HARBOR_LIMIT_IDS.historyMaxRuns, historyRing.length + 1, { profile })
  const cap = Math.max(1, Math.floor(decision.cap))
  historyRing.push(summary)
  while (historyRing.length > cap) historyRing.shift()
}

/**
 * Execute one deterministic, zero-LLM Harbor replay tick:
 * collect incidents -> freeze eval suite -> fail-closed tamper guard ->
 * 3D Pareto frontier -> double-redacted ArtifactStore persistence -> bounded ring.
 */
export async function runRsiHarborTick(
  deps: RsiHarborRunnerDeps = {},
  options: RsiHarborTickOptions = {},
): Promise<RsiHarborTickResult> {
  const fallbackRegistry = createDefaultHarborRegistry(deps.onLimitHit)
  const knobRegistry = deps.limitRegistry ?? fallbackRegistry
  const dryRun = options.dryRun === true
  const generatedAt = (deps.now ?? (() => new Date().toISOString()))()
  const notes: string[] = []
  if (Array.isArray(options.notes)) {
    for (const rawNote of options.notes) {
      const clean = scrubFreeText(rawNote)
      if (clean) notes.push(clean)
    }
  }
  let degraded = false
  let rawIncidents: readonly RsiIncidentInput[] = []

  if (deps.incidentProvider) {
    try {
      rawIncidents = await deps.incidentProvider()
    } catch (err) {
      degraded = true
      notes.push(`incidentProvider degraded: ${scrubFreeText(err instanceof Error ? err.message : String(err)) ?? 'provider_error'}`)
    }
  }

  const incidentSlice = buildBoundedSlice(
    rawIncidents, RSI_HARBOR_LIMIT_IDS.maxIncidents,
    resolveAuthority(RSI_HARBOR_LIMIT_IDS.maxIncidents, deps.limitRegistry, fallbackRegistry),
    { profile: options.profile },
  )
  if (incidentSlice.truncated) notes.push(`incidents truncated to ${incidentSlice.shown}/${incidentSlice.total}`)

  const { evalCases, evalSuiteHash } = buildFrozenEvalSuite(incidentSlice.items)
  const rawCandidates =
    options.candidates !== undefined
      ? options.candidates
      : evalCases.length > 0 && !degraded
        ? synthesizeHarborKnobCandidates({
            evalCases,
            baselineLatencyMs: options.baselineLatencyMs,
            totalTasks: options.totalTasks,
            limitRegistry: knobRegistry,
            profile: options.profile,
          })
        : []

  const candidateSlice = buildBoundedSlice(
    rawCandidates, RSI_HARBOR_LIMIT_IDS.maxCandidates,
    resolveAuthority(RSI_HARBOR_LIMIT_IDS.maxCandidates, deps.limitRegistry, fallbackRegistry),
    { profile: options.profile },
  )
  if (candidateSlice.truncated) notes.push(`candidates truncated to ${candidateSlice.shown}/${candidateSlice.total}`)

  const { rejections, pareto, candidateIds } = auditAndEvaluateCandidates(candidateSlice.items, knobRegistry, degraded)
  const runId =
    scrubFreeText(options.runId) ??
    `harbor-${sha256Hex([generatedAt, evalSuiteHash, ...candidateIds].join('|')).slice(0, 12)}`

  const report: RsiHarborReplayReport = Object.freeze({
    schemaVersion: 1, runId, generatedAt, dryRun, evalSuiteHash, evalCases,
    examGuard: Object.freeze({
      enforced: true as const, ruleCount: EXAM_GUARD_RULES.length,
      checkedCandidates: candidateIds.length, rejectedCount: rejections.length,
      rules: EXAM_GUARD_RULES, rejections,
    }),
    pareto, tunableKnobs: Object.freeze(summarizeTunableKnobs(knobRegistry)), degraded, notes: Object.freeze(notes),
  })

  const storageRes = await persistReportArtifact(
    report, deps, resolveAuthority(RSI_HARBOR_LIMIT_IDS.maxArtifactBytes, deps.limitRegistry, fallbackRegistry), options.profile,
  )
  const summary: RsiHarborRunSummary = Object.freeze({
    runId, executedAt: generatedAt, dryRun, ...storageRes,
    evalCaseCount: evalCases.length, evalSuiteHash, candidateCount: candidateIds.length,
    frontierCount: pareto.frontier.length, dominatedCount: pareto.dominated.length,
    disqualifiedCount: pareto.disqualified.length, recommendedId: pareto.recommendedId,
    tamperViolationCount: rejections.reduce((sum, r) => sum + r.violations.length, 0),
    tunableKnobCount: report.tunableKnobs.length, degraded,
  })

  const historyAuthority = resolveAuthority(
    RSI_HARBOR_LIMIT_IDS.historyMaxRuns,
    deps.limitRegistry,
    fallbackRegistry,
  )
  if (deps.artifactDir && storageRes.persisted) {
    persistRunSummaryToDiskIndex(summary, deps.artifactDir, historyAuthority, options.profile)
  }
  recordRunInBoundedHistory(summary, historyAuthority, options.profile)
  return Object.freeze({ summary, report, ...storageRes })
}

/** Merge on-disk persisted runs + in-memory ring, deduplicated by runId (preferring persisted). */
export function getRsiHarborHistory(
  limit?: number,
  opts?: { artifactDir?: string },
): RsiHarborRunSummary[] {
  const resolvedDir = opts?.artifactDir !== undefined ? opts.artifactDir : resolveDefaultHarborArtifactDir()
  const persisted = resolvedDir.trim() ? readPersistedRsiHarborHistory(resolvedDir) : []
  const inMemory = [...historyRing].reverse()
  return mergeHarborRunHistories(persisted, inMemory, limit)
}

export function getRecentRsiHarborRuns(
  limit?: number,
  opts?: { artifactDir?: string },
): readonly RsiHarborRunSummary[] {
  if (opts?.artifactDir !== undefined) {
    return Object.freeze(getRsiHarborHistory(limit, opts))
  }
  return Object.freeze(sliceHarborLimit([...historyRing].reverse(), limit))
}

export function getLatestRsiHarborSummary(opts?: { artifactDir?: string }): RsiHarborRunSummary | null {
  if (opts?.artifactDir !== undefined) {
    return getRsiHarborHistory(1, opts)[0] ?? null
  }
  return historyRing.at(-1) ?? null
}

export function resetRsiHarborHistoryForTest(): void {
  historyRing.length = 0
}
