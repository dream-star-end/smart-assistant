#!/usr/bin/env tsx
/**
 * OCP Protocol Compliance & Compat-Layer TTL Gate (`check-ocp-protocol`).
 *
 * Mechanically enforces 3 Wave 0 invariants (zero LLM calls, <2s repo-wide):
 *   1. Production compat-layer TTL (`// ocp-compat-expires: YYYY-MM-DD`): blocks invalid/expired.
 *   2. LimitRegistry `L3_legacy_ttl` hygiene: every L3 entry carries valid unexpired `expiresAfter`.
 *   3. Wave 0 sibling artifacts (graceful skip pre-merge; required under `--strict`):
 *      `arch/metrics-registry.yaml` (`id/category/governance_tier/remediation/direction`),
 *      `docs/architecture/V6_PROTOCOL_SPEC.md`, and `packages/protocol/src/ocp/index.ts`.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { type LimitDeclaration, isValidIsoDate } from '../packages/kernel/src/limits/registry.js'
import {
  discoverPackagesProdFiles,
  statFollowSafe,
  walkDirectorySymlinkSafe,
} from './lib/prodFileDiscovery.js'

export const PROTOCOL_SPEC_REL = 'docs/architecture/V6_PROTOCOL_SPEC.md'
export const PROTOCOL_OCP_INDEX_REL = 'packages/protocol/src/ocp/index.ts'
export const METRICS_REGISTRY_REL = 'arch/metrics-registry.yaml'
export const REQUIRED_METRIC_FIELDS = [
  'id',
  'category',
  'governance_tier',
  'remediation',
  'direction',
] as const

const DAY_MS = 86_400_000
const PLACEHOLDER_RE = /^(?:todo|tbd|n\/a|none|placeholder)$/i
const COMPAT_MARKER_RE = /ocp-compat-expires:\s*([^\s*;,)]*)/gi
const SKIP_DIRS = new Set(
  'node_modules dist dist-types build coverage .git .vite .cache generated __tests__ __smoke__ test tests browser-tests evals fixtures __fixtures__ __snapshots__ vendor'.split(
    ' ',
  ),
)

export type OcpViolationCode =
  | 'OCP-COMPAT-INVALID-DATE'
  | 'OCP-COMPAT-EXPIRED'
  | 'OCP-L3-INVALID-TTL'
  | 'OCP-L3-EXPIRED-TTL'
  | 'OCP-MISSING-ARTIFACT'
  | 'OCP-METRICS-REGISTRY-INVALID'
  | 'OCP-METRICS-MISSING-FIELD'
  | 'OCP-METRICS-DUPLICATE-ID'
  | 'OCP-PROTOCOL-SPEC-INVALID'
  | 'OCP-PROTOCOL-EXPORTS-INVALID'

export interface OcpViolation {
  code: OcpViolationCode
  file: string
  line?: number
  detail: string
}

export interface CompatMarkerHit {
  file: string
  line: number
  expiresAt: string
  valid: boolean
  expired: boolean
  overdueDays: number
}

export interface L3LimitHit {
  file: string
  line: number
  id: string
  expiresAfter?: string
  valid: boolean
  expired: boolean
  overdueDays: number
}

export interface ArtifactCheckStatus {
  artifact: string
  status: 'checked' | 'skipped' | 'missing' | 'invalid'
  detail: string
}

export interface OcpProtocolCheckResult {
  ok: boolean
  today: string
  strict: boolean
  scannedFiles: number
  compatMarkers: CompatMarkerHit[]
  l3Limits: L3LimitHit[]
  artifacts: ArtifactCheckStatus[]
  violations: OcpViolation[]
  durationMs: number
}

const normRel = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '')

export function parseIsoDateMs(dateStr: string): number {
  return isValidIsoDate(dateStr) ? Date.parse(`${dateStr}T00:00:00Z`) : Number.NaN
}

export function isProductionProtocolScanFile(rel: string): boolean {
  const norm = normRel(rel)
  if (!/\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(norm) || /\.d\.ts$/.test(norm)) return false
  if (/\.(?:test|spec|integ\.test|node-test)\.[cm]?[jt]sx?$/.test(norm)) return false
  if (
    /(^|\/)(?:node_modules|dist|dist-types|build|coverage|generated|__tests__|__smoke__|test|tests|browser-tests|evals|fixtures|__fixtures__|__snapshots__|vendor)\//.test(
      norm,
    )
  ) {
    return false
  }
  if (/^claude-code-best\//.test(norm) || /^packages\/[^/]+\/agent-sandbox\//.test(norm))
    return false
  return !/(^|\/)agent-sandbox\/(?:platform-runtime|ccb-baseline|runtime|templates|skills)\//.test(
    norm,
  )
}

export function discoverProtocolScanFiles(root: string): string[] {
  const out = new Set<string>(
    discoverPackagesProdFiles({
      root,
      skipDirs: SKIP_DIRS,
      includeFile: isProductionProtocolScanFile,
      fallbackRootSrc: true,
    }),
  )
  const appsRoot = path.join(root, 'apps')
  if (statFollowSafe(appsRoot)?.isDirectory()) {
    const visitedDirs = new Set<string>()
    const appFiles: string[] = []
    for (const app of readdirSync(appsRoot, { withFileTypes: true })) {
      const appAbs = path.join(appsRoot, app.name)
      if (!app.isDirectory() && !(app.isSymbolicLink() && statFollowSafe(appAbs)?.isDirectory()))
        continue
      walkDirectorySymlinkSafe({
        root,
        relDir: `apps/${app.name}/src`,
        skipDirs: SKIP_DIRS,
        includeFile: isProductionProtocolScanFile,
        out: appFiles,
        visitedDirs,
      })
    }
    for (const f of appFiles) out.add(f)
  }
  return [...out].sort()
}

function skipQuotedOrTemplate(text: string, pos: number, quote: number) {
  const n = text.length
  let i = pos + 1
  let lines = 0
  while (i < n) {
    const c = text.charCodeAt(i)
    if (c === 92) {
      if (text.charCodeAt(i + 1) === 10) lines++
      i += 2
    } else if (c === 10) {
      lines++
      i++
      if (quote !== 96) break
    } else {
      i++
      if (c === quote) break
    }
  }
  return { next: i, lines }
}

function walkCommentsAndBraces(
  source: string,
  hooks: {
    onComment?: (text: string, startLine: number) => void
    onBraceSpan?: (start: number, end: number) => void
  },
): void {
  const n = source.length
  const braceStack: number[] = []
  const tplStack: number[] = []
  let i = 0
  let line = 1

  const scanTemplateRest = () => {
    while (i < n) {
      const ch = source.charCodeAt(i)
      if (ch === 92) {
        if (source.charCodeAt(i + 1) === 10) line++
        i += 2
      } else if (ch === 10) {
        line++
        i++
      } else if (ch === 96) {
        i++
        return
      } else if (ch === 36 && source.charCodeAt(i + 1) === 123) {
        i += 2
        tplStack.push(0)
        return
      } else i++
    }
  }

  while (i < n) {
    const ch = source.charCodeAt(i)
    if (ch === 10) {
      line++
      i++
      continue
    }
    if (tplStack.length > 0 && (ch === 125 || ch === 123)) {
      const top = tplStack[tplStack.length - 1]!
      if (ch === 125 && top === 0) {
        tplStack.pop()
        i++
        scanTemplateRest()
      } else {
        tplStack[tplStack.length - 1] = ch === 123 ? top + 1 : top - 1
        i++
      }
      continue
    }
    if (ch === 39 || ch === 34) {
      const q = skipQuotedOrTemplate(source, i, ch)
      i = q.next
      line += q.lines
      continue
    }
    if (ch === 96) {
      i++
      scanTemplateRest()
      continue
    }
    if (ch === 47 && source.charCodeAt(i + 1) === 47) {
      const start = i
      const startLine = line
      i += 2
      while (i < n && source.charCodeAt(i) !== 10) i++
      hooks.onComment?.(source.slice(start, i), startLine)
      continue
    }
    if (ch === 47 && source.charCodeAt(i + 1) === 42) {
      const start = i
      const startLine = line
      i += 2
      while (i < n) {
        if (source.charCodeAt(i) === 10) line++
        if (source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47) {
          i += 2
          break
        }
        i++
      }
      hooks.onComment?.(source.slice(start, i), startLine)
      continue
    }
    if (ch === 123) braceStack.push(i)
    else if (ch === 125 && braceStack.length > 0) hooks.onBraceSpan?.(braceStack.pop()!, i + 1)
    i++
  }
}

export function scanCompatTtlInFile(relFile: string, text: string, today: string) {
  const normFile = normRel(relFile)
  if (!text.includes('ocp-compat-expires:'))
    return { hits: [] as CompatMarkerHit[], violations: [] as OcpViolation[] }
  const todayMs = parseIsoDateMs(today)
  const hits: CompatMarkerHit[] = []
  const violations: OcpViolation[] = []

  walkCommentsAndBraces(text, {
    onComment(commentText, startLine) {
      if (!commentText.includes('ocp-compat-expires:')) return
      const commentLines = commentText.split(/\r?\n/)
      for (let offset = 0; offset < commentLines.length; offset++) {
        COMPAT_MARKER_RE.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = COMPAT_MARKER_RE.exec(commentLines[offset]!)) !== null) {
          const line = startLine + offset
          const rawDate = (m[1] ?? '').trim()
          const expireMs = parseIsoDateMs(rawDate)
          if (!Number.isFinite(expireMs)) {
            hits.push({
              file: normFile,
              line,
              expiresAt: rawDate,
              valid: false,
              expired: false,
              overdueDays: 0,
            })
            violations.push({
              code: 'OCP-COMPAT-INVALID-DATE',
              file: normFile,
              line,
              detail: `${normFile}:${line} invalid ocp-compat-expires date ${JSON.stringify(rawDate)} (expected valid YYYY-MM-DD)`,
            })
            continue
          }
          const expired = expireMs < todayMs
          const overdueDays = expired ? Math.floor((todayMs - expireMs) / DAY_MS) : 0
          hits.push({ file: normFile, line, expiresAt: rawDate, valid: true, expired, overdueDays })
          if (expired) {
            violations.push({
              code: 'OCP-COMPAT-EXPIRED',
              file: normFile,
              line,
              detail: `${normFile}:${line} compat layer expired on ${rawDate} (${overdueDays}d overdue as of ${today}); remove legacy compat branch`,
            })
          }
        }
      }
    },
  })
  return { hits, violations }
}

function lineOfOffset(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

function extractShallowObjectBody(slice: string): string {
  let out = ''
  const n = slice.length
  let i = 0
  let depth = 0
  while (i < n) {
    const ch = slice.charCodeAt(i)
    if (ch === 39 || ch === 34 || ch === 96) {
      const q = skipQuotedOrTemplate(slice, i, ch)
      if (depth <= 1) out += ch === 96 ? '""' : slice.slice(i, q.next)
      i = q.next
      continue
    }
    if (ch === 47 && slice.charCodeAt(i + 1) === 47) {
      while (i < n && slice.charCodeAt(i) !== 10) i++
      continue
    }
    if (ch === 47 && slice.charCodeAt(i + 1) === 42) {
      i += 2
      while (i < n && !(slice.charCodeAt(i) === 42 && slice.charCodeAt(i + 1) === 47)) i++
      i += 2
      continue
    }
    if (ch === 123) {
      depth++
      if (depth <= 2) out += '{'
    } else if (ch === 125) {
      if (depth <= 2) out += '}'
      depth = Math.max(0, depth - 1)
    } else if (depth <= 1) out += slice.charAt(i)
    i++
  }
  return out
}

export function scanL3LegacyLimitsInFile(relFile: string, text: string, today: string) {
  const normFile = normRel(relFile)
  if (!text.includes('L3_legacy_ttl'))
    return { hits: [] as L3LimitHit[], violations: [] as OcpViolation[] }
  const todayMs = parseIsoDateMs(today)
  const hits: L3LimitHit[] = []
  const violations: OcpViolation[] = []
  const spans: Array<{ start: number; end: number }> = []
  walkCommentsAndBraces(text, { onBraceSpan: (start, end) => spans.push({ start, end }) })
  spans.sort((a, b) => a.start - b.start)

  for (const span of spans) {
    const rawSlice = text.slice(span.start, span.end)
    if (!rawSlice.includes('L3_legacy_ttl')) continue
    const shallow = extractShallowObjectBody(rawSlice)
    if (!/(?:^|[{,\s])tier\s*:\s*['"]L3_legacy_ttl['"]/.test(shallow)) continue

    const line = lineOfOffset(text, span.start + Math.max(0, rawSlice.indexOf('L3_legacy_ttl')))
    const id = /(?:^|[{,\s])id\s*:\s*['"]([^'"]+)['"]/.exec(shallow)?.[1] ?? '<anonymous>'
    const expiresAfter = /(?:^|[{,\s])expiresAfter\s*:\s*['"]([^'"]*)['"]/.exec(shallow)?.[1]
    const expireMs = expiresAfter !== undefined ? parseIsoDateMs(expiresAfter) : Number.NaN
    if (!Number.isFinite(expireMs)) {
      hits.push({
        file: normFile,
        line,
        id,
        expiresAfter,
        valid: false,
        expired: false,
        overdueDays: 0,
      })
      violations.push({
        code: 'OCP-L3-INVALID-TTL',
        file: normFile,
        line,
        detail: `${normFile}:${line} L3_legacy_ttl limit "${id}" must declare a valid static YYYY-MM-DD expiresAfter (got ${JSON.stringify(expiresAfter)})`,
      })
      continue
    }
    const expired = expireMs < todayMs
    const overdueDays = expired ? Math.floor((todayMs - expireMs) / DAY_MS) : 0
    hits.push({ file: normFile, line, id, expiresAfter, valid: true, expired, overdueDays })
    if (expired) {
      violations.push({
        code: 'OCP-L3-EXPIRED-TTL',
        file: normFile,
        line,
        detail: `${normFile}:${line} L3_legacy_ttl limit "${id}" expired on ${expiresAfter} (${overdueDays}d overdue as of ${today}); retire or migrate to L0/L1/L2`,
      })
    }
  }
  return { hits, violations }
}

export function validateLimitDeclarationsTtl(
  decls: readonly LimitDeclaration[],
  today: string,
  sourceLabel = 'LimitRegistry',
): OcpViolation[] {
  const todayMs = parseIsoDateMs(today)
  const violations: OcpViolation[] = []
  for (const decl of decls) {
    if (decl.tier !== 'L3_legacy_ttl') continue
    const expireMs = decl.expiresAfter ? parseIsoDateMs(decl.expiresAfter) : Number.NaN
    if (!Number.isFinite(expireMs)) {
      violations.push({
        code: 'OCP-L3-INVALID-TTL',
        file: sourceLabel,
        detail: `L3_legacy_ttl limit "${decl.id}" has missing or invalid expiresAfter: ${JSON.stringify(decl.expiresAfter)}`,
      })
    } else if (expireMs < todayMs) {
      violations.push({
        code: 'OCP-L3-EXPIRED-TTL',
        file: sourceLabel,
        detail: `L3_legacy_ttl limit "${decl.id}" expired on ${decl.expiresAfter} (${Math.floor((todayMs - expireMs) / DAY_MS)}d overdue as of ${today})`,
      })
    }
  }
  return violations
}

export function validateMetricsRegistryYaml(yamlText: string, relPath = METRICS_REGISTRY_REL) {
  const violations: OcpViolation[] = []
  let parsed: unknown
  try {
    parsed = parseYaml(yamlText)
  } catch (err) {
    return {
      metricCount: 0,
      violations: [
        {
          code: 'OCP-METRICS-REGISTRY-INVALID' as const,
          file: relPath,
          detail: `${relPath} YAML parse error: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    }
  }

  let metrics: unknown[] | null = null
  if (Array.isArray(parsed)) metrics = parsed
  else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    if (Array.isArray(obj.metrics)) metrics = obj.metrics
    else if (
      obj.registry &&
      typeof obj.registry === 'object' &&
      Array.isArray((obj.registry as Record<string, unknown>).metrics)
    ) {
      metrics = (obj.registry as Record<string, unknown>).metrics as unknown[]
    }
  }
  if (!metrics || metrics.length === 0) {
    return {
      metricCount: 0,
      violations: [
        {
          code: 'OCP-METRICS-REGISTRY-INVALID' as const,
          file: relPath,
          detail: `${relPath} must contain a non-empty "metrics" array`,
        },
      ],
    }
  }

  const seenIds = new Set<string>()
  for (let idx = 0; idx < metrics.length; idx++) {
    const entry = metrics[idx]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      violations.push({
        code: 'OCP-METRICS-REGISTRY-INVALID',
        file: relPath,
        detail: `${relPath} metrics[${idx}] must be a YAML mapping/object`,
      })
      continue
    }
    const rec = entry as Record<string, unknown>
    const label = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `metrics[${idx}]`
    for (const field of REQUIRED_METRIC_FIELDS) {
      const val = rec[field]
      if (typeof val !== 'string' || !val.trim() || PLACEHOLDER_RE.test(val.trim())) {
        violations.push({
          code: 'OCP-METRICS-MISSING-FIELD',
          file: relPath,
          detail: `${relPath} metric "${label}" is missing required non-empty "${field}"`,
        })
      }
    }
    if (typeof rec.id === 'string' && rec.id.trim()) {
      const normId = rec.id.trim()
      if (seenIds.has(normId))
        violations.push({
          code: 'OCP-METRICS-DUPLICATE-ID',
          file: relPath,
          detail: `${relPath} duplicate metric id "${normId}"`,
        })
      else seenIds.add(normId)
    }
  }
  return { metricCount: metrics.length, violations }
}

export function validateProtocolSpec(
  markdownText: string,
  relPath = PROTOCOL_SPEC_REL,
): OcpViolation[] {
  const trimmed = markdownText.trim()
  if (!trimmed)
    return [{ code: 'OCP-PROTOCOL-SPEC-INVALID', file: relPath, detail: `${relPath} is empty` }]
  const violations: OcpViolation[] = []
  if (!/^#{1,3}\s+\S/m.test(trimmed)) {
    violations.push({
      code: 'OCP-PROTOCOL-SPEC-INVALID',
      file: relPath,
      detail: `${relPath} must contain structured markdown section headings`,
    })
  }
  if (!/\bOCP-\d{2}\b/.test(trimmed) && !/\bLimitRegistry\b/.test(trimmed)) {
    violations.push({
      code: 'OCP-PROTOCOL-SPEC-INVALID',
      file: relPath,
      detail: `${relPath} must reference OCP protocol rules (e.g. OCP-01 / LimitRegistry)`,
    })
  }
  return violations
}

export function validateProtocolOcpIndex(
  tsText: string,
  relPath = PROTOCOL_OCP_INDEX_REL,
): OcpViolation[] {
  const trimmed = tsText.trim()
  if (!trimmed)
    return [{ code: 'OCP-PROTOCOL-EXPORTS-INVALID', file: relPath, detail: `${relPath} is empty` }]
  const violations: OcpViolation[] = []
  if (
    !/^\s*export\s+(?:type\s+)?(?:const|function|interface|type|class|enum|\{|\*)/m.test(trimmed)
  ) {
    violations.push({
      code: 'OCP-PROTOCOL-EXPORTS-INVALID',
      file: relPath,
      detail: `${relPath} must export at least one OCP contract symbol or type`,
    })
  }
  if (/(?:import|export)[^'"\n]*from\s+['"]node:/.test(trimmed)) {
    violations.push({
      code: 'OCP-PROTOCOL-EXPORTS-INVALID',
      file: relPath,
      detail: `${relPath} is an L0 protocol entry and must not import node:* modules`,
    })
  }
  return violations
}

function checkSiblingArtifact(
  root: string,
  relPath: string,
  strict: boolean,
  validate: (content: string) => { okDetail: string; violations: OcpViolation[] },
  artifacts: ArtifactCheckStatus[],
  violations: OcpViolation[],
): void {
  const abs = path.join(root, relPath)
  if (existsSync(abs)) {
    const res = validate(readFileSync(abs, 'utf8'))
    violations.push(...res.violations)
    artifacts.push({
      artifact: relPath,
      status: res.violations.length === 0 ? 'checked' : 'invalid',
      detail: res.violations.length === 0 ? res.okDetail : `${res.violations.length} error(s)`,
    })
  } else if (strict) {
    violations.push({
      code: 'OCP-MISSING-ARTIFACT',
      file: relPath,
      detail: `missing required Wave 0 artifact ${relPath} (--strict)`,
    })
    artifacts.push({ artifact: relPath, status: 'missing', detail: 'required in --strict mode' })
  } else {
    artifacts.push({
      artifact: relPath,
      status: 'skipped',
      detail: 'not present yet (pass --strict to require)',
    })
  }
}

export function runOcpProtocolCheck(opts: {
  root: string
  today: string
  strict?: boolean
}): OcpProtocolCheckResult {
  const t0 = performance.now()
  const strict = Boolean(opts.strict)
  const files = discoverProtocolScanFiles(opts.root)
  const compatMarkers: CompatMarkerHit[] = []
  const l3Limits: L3LimitHit[] = []
  const violations: OcpViolation[] = []
  const artifacts: ArtifactCheckStatus[] = []

  for (const rel of files) {
    let text: string
    try {
      text = readFileSync(path.join(opts.root, rel), 'utf8')
    } catch {
      continue
    }
    const compat = scanCompatTtlInFile(rel, text, opts.today)
    compatMarkers.push(...compat.hits)
    violations.push(...compat.violations)
    const l3 = scanL3LegacyLimitsInFile(rel, text, opts.today)
    l3Limits.push(...l3.hits)
    violations.push(...l3.violations)
  }

  checkSiblingArtifact(
    opts.root,
    METRICS_REGISTRY_REL,
    strict,
    (c) => {
      const r = validateMetricsRegistryYaml(c, METRICS_REGISTRY_REL)
      return { okDetail: `${r.metricCount} metric(s) validated`, violations: r.violations }
    },
    artifacts,
    violations,
  )
  checkSiblingArtifact(
    opts.root,
    PROTOCOL_SPEC_REL,
    strict,
    (c) => ({
      okDetail: 'valid protocol specification',
      violations: validateProtocolSpec(c, PROTOCOL_SPEC_REL),
    }),
    artifacts,
    violations,
  )
  checkSiblingArtifact(
    opts.root,
    PROTOCOL_OCP_INDEX_REL,
    strict,
    (c) => ({
      okDetail: 'valid L0 OCP exports',
      violations: validateProtocolOcpIndex(c, PROTOCOL_OCP_INDEX_REL),
    }),
    artifacts,
    violations,
  )

  return {
    ok: violations.length === 0,
    today: opts.today,
    strict,
    scannedFiles: files.length,
    compatMarkers,
    l3Limits,
    artifacts,
    violations,
    durationMs: Math.round(performance.now() - t0),
  }
}

function parseArgs(argv: readonly string[]) {
  let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  let today = new Date().toISOString().slice(0, 10)
  let strict = false
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--strict') strict = true
    else if (a === '--json') json = true
    else if (a === '--root' && argv[i + 1]) root = path.resolve(argv[++i]!)
    else if (a === '--today' && argv[i + 1]) today = argv[++i]!
    else if (a === '--help' || a === '-h') return { help: true as const }
    else throw new Error(`Unknown or incomplete argument: ${a}`)
  }
  if (!isValidIsoDate(today))
    throw new Error(`invalid --today date ${JSON.stringify(today)} (expected valid YYYY-MM-DD)`)
  return { help: false as const, root, today, strict, json }
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  let opts: ReturnType<typeof parseArgs>
  try {
    opts = parseArgs(argv)
  } catch (err) {
    console.error(`[check-ocp-protocol] ERROR: ${err instanceof Error ? err.message : String(err)}`)
    return 2
  }
  if (opts.help) {
    console.log(
      'Usage: tsx scripts/check-ocp-protocol.ts [--root <dir>] [--today YYYY-MM-DD] [--strict] [--json]',
    )
    return 0
  }
  const result = runOcpProtocolCheck({ root: opts.root, today: opts.today, strict: opts.strict })
  if (opts.json) console.log(JSON.stringify(result, null, 2))
  else {
    for (const art of result.artifacts) {
      if (art.status === 'skipped')
        console.log(`[check-ocp-protocol] skip ${art.artifact}: ${art.detail}`)
    }
    if (result.violations.length > 0) {
      console.error(
        `[check-ocp-protocol] FAIL: ${result.violations.length} violation(s) (scanned ${result.scannedFiles} files in ${result.durationMs}ms, today=${result.today}):`,
      )
      for (const v of result.violations) console.error(`  - [${v.code}] ${v.detail}`)
    } else {
      console.log(
        `[check-ocp-protocol] PASS: compatMarkers=${result.compatMarkers.length} l3Limits=${result.l3Limits.length} scannedFiles=${result.scannedFiles} (${result.durationMs}ms, today=${result.today})`,
      )
    }
  }
  return result.ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main())
}
