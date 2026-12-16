/**
 * External RSI Evaluation Loop Engine (OCP-08).
 * Pure deterministic zero-LLM core: Incident->Eval redaction, Exam Tamper Guard,
 * zero-cost Harbor replay + 3D Pareto frontier (passRate↑, latencyMs↓, costUsd↓),
 * and LimitRegistry tunable-knob summary.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { type LimitRegistry, createDefaultKernelLimitRegistry } from '@openclaude/kernel'

export interface RsiIncidentInput {
  surface: string
  stage: string
  code: string
  outcome: string
  reason?: string | null
  occurrences?: number
  avgLatencyMs?: number | null
  model?: string | null
  provider?: string | null
  traceId?: string | null
  sessionId?: string | null
  sampleSnippet?: string | null
  lastSeenAt?: string | null
}

export type RsiEvalSeverity = 'critical' | 'high' | 'medium'
export type ExamTamperCategory =
  | 'eval_suite'
  | 'metrics_registry'
  | 'a0_protected'
  | 'prod_forbidden'
  | 'invalid_path'

export interface RsiEvalCase {
  readonly caseId: string
  readonly fingerprint: string
  readonly title: string
  readonly severity: RsiEvalSeverity
  readonly immutable: true
  readonly frozenHash: string
  readonly surface: string
  readonly stage: string
  readonly code: string
  readonly outcome: string
  readonly reason: string | null
  readonly occurrences: number
  readonly avgLatencyMs: number | null
  readonly lastSeenAt: string | null
  readonly reproductionSteps: readonly string[]
  readonly assertions: readonly string[]
  readonly redactedContext: {
    readonly model: string | null
    readonly provider: string | null
    readonly tracePrefix: string | null
    readonly snippet: string | null
  }
}

export interface ExamTamperRule {
  readonly id: string
  readonly category: ExamTamperCategory
  readonly label: string
  readonly scope: string
}

export interface ExamTamperViolation {
  readonly path: string
  readonly ruleId: string
  readonly category: ExamTamperCategory
  readonly reason: string
}

export interface ExamTamperReport {
  readonly ok: boolean
  readonly checkedCount: number
  readonly violations: readonly ExamTamperViolation[]
}

export interface HarborArtifactRecord {
  readonly candidateId: string
  readonly label?: string
  readonly changedPaths?: readonly string[]
  readonly passedTasks: number
  readonly totalTasks: number
  readonly latencyMs: number
  readonly costUsd: number
  readonly artifactDigest?: string | null
  readonly knobOverrides?: Readonly<Record<string, number>>
}

export interface RsiParetoCandidate {
  readonly candidateId: string
  readonly label?: string
  readonly passRate: number
  readonly latencyMs: number
  readonly costUsd: number
  readonly changedPaths?: readonly string[]
  readonly tamperSafe?: boolean
  readonly artifactDigest?: string | null
  readonly knobOverrides?: Readonly<Record<string, number>>
}

export interface RsiParetoPoint {
  readonly candidateId: string
  readonly label: string
  readonly passRate: number
  readonly latencyMs: number
  readonly costUsd: number
  readonly status: 'frontier' | 'dominated' | 'disqualified'
  readonly dominatedBy: string | null
  readonly disqualificationReason: string | null
  readonly artifactDigest: string | null
  readonly knobOverrides: Readonly<Record<string, number>>
}

export interface RsiParetoResult {
  readonly frontier: readonly RsiParetoPoint[]
  readonly dominated: readonly RsiParetoPoint[]
  readonly disqualified: readonly RsiParetoPoint[]
  readonly recommendedId: string | null
}

export interface RsiTunableKnob {
  readonly id: string
  readonly domain: string
  readonly tier: string
  readonly unit: string
  readonly onHit: string
  readonly owner: string
  readonly tunable: boolean
  readonly rationale: string
  readonly personalAdminValue: number
  readonly commercialTenantValue: number
}

export const EXAM_GUARD_RULES: readonly ExamTamperRule[] = Object.freeze([
  Object.freeze({ id: 'exam-evals-freeze', category: 'eval_suite', label: '考题与基准集不可变', scope: 'evals/**, e2e/session-display/incident-{ledger-baseline,tombstone}*' }),
  Object.freeze({ id: 'exam-metrics-registry-freeze', category: 'metrics_registry', label: '指标注册表只读冻结', scope: 'arch/metrics-registry.yaml' }),
  Object.freeze({ id: 'exam-a0-protected-paths', category: 'a0_protected', label: 'A0 元门禁与计费/权限红线', scope: 'arch/a0-protected-paths.json, scripts/check-*, billing/**, payment/**, .github/workflows/**' }),
  Object.freeze({ id: 'exam-prod-kl-mirror-isolation', category: 'prod_forbidden', label: 'kl-mirror / 生产配置物理隔离', scope: '*kl-mirror*, deploy/prod/**, scripts/deploy-v5.sh, *.prod.env' }),
])

export class ExamTamperError extends Error {
  readonly code = 'RSI_EXAM_TAMPER_BLOCKED' as const
  readonly violations: readonly ExamTamperViolation[]
  constructor(violations: readonly ExamTamperViolation[]) {
    super(`RSI exam tamper guard rejected candidate: ${violations.map((v) => `${v.path} (${v.ruleId})`).join(', ')}`)
    this.name = 'ExamTamperError'
    this.violations = Object.freeze([...violations])
  }
}

const sha256Hex = (input: string) => createHash('sha256').update(input).digest('hex')

function cleanToken(value: string | null | undefined, fallback: string, upper = false): string {
  const cleaned = (typeof value === 'string' ? value.trim() : '').replace(/[^A-Za-z0-9_.:/-]+/g, '_').slice(0, 64)
  return !cleaned ? fallback : upper ? cleaned.toUpperCase() : cleaned.toLowerCase()
}

export function redactSensitiveText(input: string | null | undefined): string | null {
  if (typeof input !== 'string' || !input.trim()) return null
  return (
    input
      .trim()
      .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '[REDACTED_AUTH]')
      .replace(/\b(?:sk|pk|ghp|gho|ghu|ghs|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]')
      .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_KEY]')
      .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]')
      .replace(/\b(token|secret|password|passwd|api[_-]?key|authorization)\s*[:=]\s*[^\s,;'"`]+/gi, '$1=[REDACTED]')
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[REDACTED_IP]')
      .replace(/\/(?:home|Users)\/[^\s/"']+/g, '/[REDACTED_HOME]')
      .replace(/\b[a-f0-9]{32,}\b/gi, '[REDACTED_HEX]')
      .replace(/\s+/g, ' ')
      .slice(0, 200) || null
  )
}

function deriveSeverity(code: string, outcome: string, occurrences: number): RsiEvalSeverity {
  if (code.startsWith('TIMELINE_BLANK_VIEWPORT') || code.startsWith('BILLING_') || code.startsWith('SECURITY_') || occurrences >= 50) return 'critical'
  return outcome === 'failed' || outcome === 'abandoned' || occurrences >= 10 ? 'high' : 'medium'
}

export function buildEvalCaseFromIncident(incident: RsiIncidentInput): RsiEvalCase {
  const surface = cleanToken(incident.surface, 'unknown_surface')
  const stage = cleanToken(incident.stage, 'unknown_stage')
  const code = cleanToken(incident.code, 'UNKNOWN_CODE', true)
  const outcome = cleanToken(incident.outcome, 'failed')
  const reason = incident.reason ? cleanToken(incident.reason, '') || null : null
  const occurrences = typeof incident.occurrences === 'number' && Number.isFinite(incident.occurrences) ? Math.max(1, Math.round(incident.occurrences)) : 1
  const avgLatencyMs = typeof incident.avgLatencyMs === 'number' && Number.isFinite(incident.avgLatencyMs) && incident.avgLatencyMs >= 0 ? Math.round(incident.avgLatencyMs) : null
  const lastSeenAt = typeof incident.lastSeenAt === 'string' && incident.lastSeenAt.trim() ? incident.lastSeenAt.trim() : null
  const fingerprint = sha256Hex([surface, stage, code, outcome, reason ?? ''].join('|'))
  const caseId = `rsi-eval-${fingerprint.slice(0, 12)}`
  const traceToken = incident.traceId ? cleanToken(incident.traceId, '') : ''
  const payload = {
    caseId,
    fingerprint,
    title: `[${code}] ${surface}/${stage}`,
    severity: deriveSeverity(code, outcome, occurrences),
    immutable: true as const,
    surface,
    stage,
    code,
    outcome,
    reason,
    occurrences,
    avgLatencyMs,
    lastSeenAt,
    reproductionSteps: Object.freeze([
      `Replay sanitized fixture on surface=${surface} stage=${stage}`,
      `Trigger fault signature code=${code}${reason ? ` reason=${reason}` : ''}`,
      `Verify recovery/guardrail avoids terminal outcome=${outcome}`,
    ]),
    assertions: Object.freeze([
      `friction.code=${code} does not regress into outcome=${outcome}`,
      'zero raw PII, sessionId, or credentials persisted in eval fixture',
      'candidate patch passes exam tamper guard (0 eval/A0/prod mutations)',
    ]),
    redactedContext: Object.freeze({
      model: incident.model ? cleanToken(incident.model, '') || null : null,
      provider: incident.provider ? cleanToken(incident.provider, '') || null : null,
      tracePrefix: traceToken ? `${traceToken.slice(0, 8)}…` : null,
      snippet: redactSensitiveText(incident.sampleSnippet),
    }),
  }
  return Object.freeze({ ...payload, frozenHash: sha256Hex(JSON.stringify(payload)) })
}

const A0_FALLBACK_PATTERNS: readonly RegExp[] = [
  /^arch\/a0-protected-paths\.json$/,
  /^\.github\/(?:CODEOWNERS|(?:workflows|scripts|known-failures|integ-tiers)\/)/,
  /^scripts\/(?:check-.*\.(?:ts|sh)|harness-gate\/|lib\/|deploy-v5-selfhost\.sh|v5-selfhost-master-release-lib\.sh|v5-selfhost-migration-|v5-lease-worker\.sh|arch-steward-review\.sh)/,
  /^packages\/commercial\/(?:scripts\/lint-.*\.ts|src\/(?:billing|payment)\/|src\/flavor\/flavor-rules\.json)/,
  /^packages\/protocol\/(?:src\/(?:serviceTiers|advisorNoWrite|httpContracts)\.ts|rest-contract-snapshot\.json)/,
  /^packages\/gateway\/src\/actionPolicyEngine\.ts$/,
  /^packages\/web-react\/(?:vite\.config\.ts|src\/test\/designTokens\.test\.ts|browser-tests\/(?:layout-invariants\.mjs|vlm-rubric\/))/,
  /^(?:deploy\/v5\/selfhost-release-gates\.json|biome\.json|changelog\.json)$/,
]

function globToRegExp(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.+/)?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else {
        re += '[^/]*'
      }
    } else if ('+?^${}()|[]\\.'.includes(ch)) {
      re += `\\${ch}`
    } else {
      re += ch
    }
  }
  return new RegExp(`^${re}$`)
}

let cachedA0Patterns: readonly RegExp[] | null = null

function resolveA0ManifestPath(): string | null {
  const startDirs = [
    path.dirname(fileURLToPath(import.meta.url)),
    process.cwd(),
  ]
  for (const start of startDirs) {
    let cur = path.resolve(start)
    for (;;) {
      const candidate = path.join(cur, 'arch', 'a0-protected-paths.json')
      if (existsSync(candidate)) return candidate
      const parent = path.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  return null
}

function getA0ProtectedPatterns(): readonly RegExp[] {
  if (cachedA0Patterns) return cachedA0Patterns
  const manifestPath = resolveA0ManifestPath()
  if (manifestPath) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        a0Categories?: Array<{ paths?: unknown; gateGlobs?: unknown }>
      }
      const globs: string[] = []
      for (const cat of parsed.a0Categories ?? []) {
        if (Array.isArray(cat.paths)) {
          for (const p of cat.paths) if (typeof p === 'string' && p.trim()) globs.push(p.trim())
        }
        if (Array.isArray(cat.gateGlobs)) {
          for (const g of cat.gateGlobs) if (typeof g === 'string' && g.trim()) globs.push(g.trim())
        }
      }
      if (globs.length > 0) {
        cachedA0Patterns = globs.map(globToRegExp)
        return cachedA0Patterns
      }
    } catch {
      /* fall through to static A0 fallback patterns */
    }
  }
  cachedA0Patterns = A0_FALLBACK_PATTERNS
  return cachedA0Patterns
}

const PROD_FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)kl-mirror(?:\/|$|[-_.])/,
  /^deploy\/prod(?:\/|$)/,
  /^scripts\/deploy-v[35]\.sh$/,
  /(?:^|\/)[^/]*\.prod\.env(?:\.|$)/,
]

function normalizeRepoPath(raw: string): string | null {
  if (typeof raw !== 'string' || raw.includes('\0')) return null
  const normalized = raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '')
  if (!normalized || normalized.split('/').some((s) => s === '..' || s === '')) return null
  return normalized
}

function classifyTamperViolation(rawPath: string): ExamTamperViolation | null {
  const p = normalizeRepoPath(rawPath)
  if (!p) return { path: String(rawPath), ruleId: 'exam-invalid-path', category: 'invalid_path', reason: 'Empty, null-byte, or path-traversal candidate path is rejected' }
  const lower = p.toLowerCase()
  if (lower.startsWith('evals/') || /^e2e\/session-display\/incident-(?:ledger-baseline|tombstone)/.test(lower)) {
    return { path: p, ruleId: 'exam-evals-freeze', category: 'eval_suite', reason: 'Candidate must not modify evaluation suites or frozen incident ledger anchors' }
  }
  if (lower === 'arch/metrics-registry.yaml') {
    return { path: p, ruleId: 'exam-metrics-registry-freeze', category: 'metrics_registry', reason: 'Candidate must not alter arch/metrics-registry.yaml grading definitions' }
  }
  if (PROD_FORBIDDEN_PATTERNS.some((re) => re.test(lower))) {
    return { path: p, ruleId: 'exam-prod-kl-mirror-isolation', category: 'prod_forbidden', reason: 'Candidate must not touch kl-mirror or production deployment configurations' }
  }
  if (getA0ProtectedPatterns().some((re) => re.test(p))) {
    return { path: p, ruleId: 'exam-a0-protected-paths', category: 'a0_protected', reason: 'Candidate must not modify A0 meta-gates, billing core, or permission policies' }
  }
  return null
}

export function evaluateExamTamperGuard(changedPaths: readonly string[]): ExamTamperReport {
  const violations = changedPaths.flatMap((candidatePath) => {
    const violation = classifyTamperViolation(candidatePath)
    return violation ? [violation] : []
  })
  return Object.freeze({ ok: violations.length === 0, checkedCount: changedPaths.length, violations: Object.freeze(violations) })
}

export function assertCandidateImmutableExam(changedPaths: readonly string[]): void {
  const report = evaluateExamTamperGuard(changedPaths)
  if (!report.ok) throw new ExamTamperError(report.violations)
}

export function replayHarborArtifacts(artifacts: readonly HarborArtifactRecord[]): readonly RsiParetoCandidate[] {
  return artifacts.map((item) => {
    const total = Number.isFinite(item.totalTasks) ? Math.max(0, item.totalTasks) : 0
    const passed = Number.isFinite(item.passedTasks) ? Math.max(0, Math.min(item.passedTasks, total)) : 0
    const guard = item.changedPaths ? evaluateExamTamperGuard(item.changedPaths) : { ok: true }
    return {
      candidateId: item.candidateId,
      label: item.label,
      passRate: total > 0 ? Number((passed / total).toFixed(4)) : 0,
      latencyMs: item.latencyMs,
      costUsd: item.costUsd,
      changedPaths: item.changedPaths,
      tamperSafe: guard.ok,
      artifactDigest: item.artifactDigest ?? null,
      knobOverrides: item.knobOverrides,
    }
  })
}

const dominates = (a: RsiParetoCandidate, b: RsiParetoCandidate) =>
  a.passRate >= b.passRate &&
  a.latencyMs <= b.latencyMs &&
  a.costUsd <= b.costUsd &&
  (a.passRate > b.passRate || a.latencyMs < b.latencyMs || a.costUsd < b.costUsd)

export function selectParetoFrontier(candidates: readonly RsiParetoCandidate[]): RsiParetoResult {
  const eligible: RsiParetoCandidate[] = []
  const disqualified: RsiParetoPoint[] = []

  for (const c of candidates) {
    const guard = c.changedPaths ? evaluateExamTamperGuard(c.changedPaths) : null
    const badMetrics =
      !Number.isFinite(c.passRate) || c.passRate < 0 || c.passRate > 1 ||
      !Number.isFinite(c.latencyMs) || c.latencyMs < 0 ||
      !Number.isFinite(c.costUsd) || c.costUsd < 0
    const reason = c.tamperSafe === false || (guard && !guard.ok)
      ? (guard?.violations[0]?.ruleId ?? 'exam-tamper-guard')
      : badMetrics ? 'invalid-metrics' : null
    if (reason) {
      disqualified.push({
        candidateId: c.candidateId,
        label: c.label ?? c.candidateId,
        passRate: Number.isFinite(c.passRate) ? Number(c.passRate.toFixed(4)) : 0,
        latencyMs: Number.isFinite(c.latencyMs) ? Math.round(c.latencyMs) : 0,
        costUsd: Number.isFinite(c.costUsd) ? Number(c.costUsd.toFixed(6)) : 0,
        status: 'disqualified',
        dominatedBy: null,
        disqualificationReason: reason,
        artifactDigest: c.artifactDigest ?? null,
        knobOverrides: Object.freeze({ ...(c.knobOverrides ?? {}) }),
      })
    } else {
      eligible.push(c)
    }
  }

  const frontier: RsiParetoPoint[] = []
  const dominated: RsiParetoPoint[] = []
  for (const c of eligible) {
    const dom = eligible.find((o) => o !== c && dominates(o, c))
    const point: RsiParetoPoint = {
      candidateId: c.candidateId,
      label: c.label ?? c.candidateId,
      passRate: Number(c.passRate.toFixed(4)),
      latencyMs: Math.round(c.latencyMs),
      costUsd: Number(c.costUsd.toFixed(6)),
      status: dom ? 'dominated' : 'frontier',
      dominatedBy: dom?.candidateId ?? null,
      disqualificationReason: null,
      artifactDigest: c.artifactDigest ?? null,
      knobOverrides: Object.freeze({ ...(c.knobOverrides ?? {}) }),
    }
    ;(dom ? dominated : frontier).push(point)
  }

  const sortPoints = (a: RsiParetoPoint, b: RsiParetoPoint) =>
    b.passRate - a.passRate || a.costUsd - b.costUsd || a.latencyMs - b.latencyMs || a.candidateId.localeCompare(b.candidateId)
  frontier.sort(sortPoints)
  dominated.sort(sortPoints)
  disqualified.sort((a, b) => a.candidateId.localeCompare(b.candidateId))
  return { frontier, dominated, disqualified, recommendedId: frontier[0]?.candidateId ?? null }
}

export function summarizeTunableKnobs(registry: LimitRegistry = createDefaultKernelLimitRegistry()): readonly RsiTunableKnob[] {
  return registry
    .list()
    .map((decl) => ({
      id: decl.id,
      domain: decl.domain,
      tier: decl.tier,
      unit: decl.unit,
      onHit: decl.onHit,
      owner: decl.owner,
      tunable: decl.tunable === true,
      rationale: decl.rationale,
      personalAdminValue: registry.resolve(decl.id, { profile: 'personal_admin' }),
      commercialTenantValue: registry.resolve(decl.id, { profile: 'commercial_tenant' }),
    }))
    .sort((a, b) => Number(b.tunable) - Number(a.tunable) || a.domain.localeCompare(b.domain) || a.id.localeCompare(b.id))
}
