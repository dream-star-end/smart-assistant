#!/usr/bin/env tsx
/**
 * OCP Protocol Compliance & Compat-Layer TTL Gate (`check-ocp-protocol`).
 *
 * Mechanically enforces 3 Wave 0 invariants (zero LLM calls, <2s repo-wide):
 *   1. Production compat-layer TTL: scans production TS/TSX/JS/MJS/CJS comments for
 *      `// ocp-compat-expires: YYYY-MM-DD` (and block comments) and blocks any invalid
 *      or expired (`< today`) marker to prevent permanent dual-track code.
 *   2. LimitRegistry `L3_legacy_ttl` hygiene: scans LimitRegistry declarations across
 *      production code (and provides a runtime helper for `LimitDeclaration[]`) to ensure
 *      every `L3_legacy_ttl` entry declares a valid, non-expired `expiresAfter` ISO date.
 *   3. Wave 0 sibling artifact structure & exports (graceful skip before Wave 0 merge;
 *      required under `--strict`):
 *        - `arch/metrics-registry.yaml`: every metric must define non-empty
 *          `id`, `category`, `governance_tier`, `remediation`, `direction` (unique `id`).
 *        - `docs/architecture/V6_PROTOCOL_SPEC.md`: non-empty spec with OCP sections.
 *        - `packages/protocol/src/ocp/index.ts`: valid L0 exports with zero `node:*` imports.
 *
 * Usage:
 *   npx tsx scripts/check-ocp-protocol.ts [--root <dir>] [--today YYYY-MM-DD] [--strict] [--json]
 *
 * Exit codes:
 *   0 - pass
 *   1 - protocol/TTL/schema violation (or missing sibling artifact under --strict)
 *   2 - invalid CLI usage / invalid --today date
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

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'dist-types',
  'build',
  'coverage',
  '.git',
  '.vite',
  '.cache',
  'generated',
  '__tests__',
  '__smoke__',
  'test',
  'tests',
  'browser-tests',
  'evals',
  'fixtures',
  '__fixtures__',
  '__snapshots__',
  'vendor',
])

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

export function parseIsoDateMs(dateStr: string): number {
  if (!isValidIsoDate(dateStr)) return Number.NaN
  return Date.parse(`${dateStr}T00:00:00Z`)
}

export function isProductionProtocolScanFile(relPosix: string): boolean {
  const norm = relPosix.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!/\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(norm) || /\.d\.ts$/.test(norm)) return false
  if (/\.(?:test|spec|integ\.test|node-test)\.[cm]?[jt]sx?$/.test(norm)) return false
  if (
    /(^|\/)(?:node_modules|dist|dist-types|build|coverage|generated|__tests__|__smoke__|test|tests|browser-tests|evals|fixtures|__fixtures__|__snapshots__|vendor)\//.test(
      norm,
    )
  ) {
    return false
  }
  if (/^claude-code-best\//.test(norm)) return false
  if (/^packages\/[^/]+\/agent-sandbox\//.test(norm)) return false
  return !/(^|\/)agent-sandbox\/(?:platform-runtime|ccb-baseline|runtime|templates|skills)\//.test(
    norm,
  )
}

export function discoverProtocolScanFiles(root: string): string[] {
  const pkgFiles = discoverPackagesProdFiles({
    root,
    skipDirs: SKIP_DIRS,
    includeFile: isProductionProtocolScanFile,
    fallbackRootSrc: true,
  })
  const out = new Set<string>(pkgFiles)
  const visitedDirs = new Set<string>()
  const appsRoot = path.join(root, 'apps')
  if (statFollowSafe(appsRoot)?.isDirectory()) {
    const appFiles: string[] = []
    for (const app of readdirSync(appsRoot, { withFileTypes: true })) {
      const appAbs = path.join(appsRoot, app.name)
      const isDir =
        app.isDirectory() ||
        (app.isSymbolicLink() && Boolean(statFollowSafe(appAbs)?.isDirectory()))
      if (!isDir) continue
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

interface CommentSpan {
  text: string
  startLine: number
}

/** Extract real JS/TS comments while skipping string and template literals. */
function extractComments(source: string): CommentSpan[] {
  const comments: CommentSpan[] = []
  const n = source.length
  let i = 0
  let line = 1
  const templateBraceStack: number[] = []

  const scanTemplateRemainder = () => {
    while (i < n) {
      const ch = source.charCodeAt(i)
      if (ch === 92) {
        if (i + 1 < n && source.charCodeAt(i + 1) === 10) line++
        i += 2
        continue
      }
      if (ch === 10) {
        line++
        i++
        continue
      }
      if (ch === 96) {
        i++
        return
      }
      if (ch === 36 && i + 1 < n && source.charCodeAt(i + 1) === 123) {
        i += 2
        templateBraceStack.push(0)
        return
      }
      i++
    }
  }

  while (i < n) {
    const ch = source.charCodeAt(i)
    if (ch === 10) {
      line++
      i++
      continue
    }

    if (ch === 125 && templateBraceStack.length > 0) {
      const top = templateBraceStack[templateBraceStack.length - 1]!
      if (top === 0) {
        templateBraceStack.pop()
        i++
        scanTemplateRemainder()
        continue
      }
      templateBraceStack[templateBraceStack.length - 1] = top - 1
      i++
      continue
    }
    if (ch === 123 && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] =
        templateBraceStack[templateBraceStack.length - 1]! + 1
      i++
      continue
    }

    // String literals
    if (ch === 39 || ch === 34) {
      i++
      while (i < n) {
        const c = source.charCodeAt(i)
        if (c === 92) {
          if (i + 1 < n && source.charCodeAt(i + 1) === 10) line++
          i += 2
          continue
        }
        if (c === 10) {
          line++
          i++
          break
        }
        i++
        if (c === ch) break
      }
      continue
    }

    // Template literals
    if (ch === 96) {
      i++
      scanTemplateRemainder()
      continue
    }

    // Line & block comments
    if (ch === 47 && i + 1 < n) {
      const next = source.charCodeAt(i + 1)
      if (next === 47) {
        const start = i
        const startLine = line
        i += 2
        while (i < n && source.charCodeAt(i) !== 10) i++
        comments.push({ text: source.slice(start, i), startLine })
        continue
      }
      if (next === 42) {
        const start = i
        const startLine = line
        i += 2
        while (i < n) {
          const c = source.charCodeAt(i)
          if (c === 10) line++
          if (c === 42 && i + 1 < n && source.charCodeAt(i + 1) === 47) {
            i += 2
            break
          }
          i++
        }
        comments.push({ text: source.slice(start, i), startLine })
        continue
      }
    }

    i++
  }

  return comments
}

export function scanCompatTtlInFile(
  relFile: string,
  text: string,
  today: string,
): { hits: CompatMarkerHit[]; violations: OcpViolation[] } {
  const normFile = relFile.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!text.includes('ocp-compat-expires:')) return { hits: [], violations: [] }

  const todayMs = parseIsoDateMs(today)
  const hits: CompatMarkerHit[] = []
  const violations: OcpViolation[] = []

  for (const c of extractComments(text)) {
    if (!c.text.includes('ocp-compat-expires:')) continue
    const commentLines = c.text.split(/\r?\n/)
    for (let offset = 0; offset < commentLines.length; offset++) {
      const lineStr = commentLines[offset]!
      COMPAT_MARKER_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = COMPAT_MARKER_RE.exec(lineStr)) !== null) {
        const lineNo = c.startLine + offset
        const rawDate = (match[1] ?? '').trim()
        const expireMs = parseIsoDateMs(rawDate)
        if (!Number.isFinite(expireMs)) {
          hits.push({
            file: normFile,
            line: lineNo,
            expiresAt: rawDate,
            valid: false,
            expired: false,
            overdueDays: 0,
          })
          violations.push({
            code: 'OCP-COMPAT-INVALID-DATE',
            file: normFile,
            line: lineNo,
            detail: `${normFile}:${lineNo} invalid ocp-compat-expires date ${JSON.stringify(rawDate)} (expected valid YYYY-MM-DD)`,
          })
          continue
        }
        const expired = expireMs < todayMs
        const overdueDays = expired ? Math.floor((todayMs - expireMs) / DAY_MS) : 0
        hits.push({
          file: normFile,
          line: lineNo,
          expiresAt: rawDate,
          valid: true,
          expired,
          overdueDays,
        })
        if (expired) {
          violations.push({
            code: 'OCP-COMPAT-EXPIRED',
            file: normFile,
            line: lineNo,
            detail: `${normFile}:${lineNo} compat layer expired on ${rawDate} (${overdueDays}d overdue as of ${today}); remove legacy compat branch`,
          })
        }
      }
    }
  }

  return { hits, violations }
}

function lineOfOffset(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++
  }
  return line
}

/**
 * Given a balanced `{ ... }` object-literal slice, strip comments and collapse nested
 * `{ ... }` blocks to `{}` so regex matching inspects ONLY direct top-level properties
 * of this object literal (never leaking properties from inner closures or outer blocks).
 */
function extractShallowObjectBody(slice: string): string {
  let out = ''
  const n = slice.length
  let i = 0
  let depth = 0
  while (i < n) {
    const ch = slice.charCodeAt(i)
    if (ch === 39 || ch === 34) {
      const start = i
      i++
      while (i < n) {
        const c = slice.charCodeAt(i)
        if (c === 92) {
          i += 2
          continue
        }
        i++
        if (c === ch) break
      }
      if (depth <= 1) out += slice.slice(start, i)
      continue
    }
    if (ch === 96) {
      i++
      while (i < n) {
        const c = slice.charCodeAt(i)
        if (c === 92) {
          i += 2
          continue
        }
        i++
        if (c === 96) break
      }
      if (depth <= 1) out += '""'
      continue
    }
    if (ch === 47 && i + 1 < n) {
      const next = slice.charCodeAt(i + 1)
      if (next === 47) {
        while (i < n && slice.charCodeAt(i) !== 10) i++
        continue
      }
      if (next === 42) {
        i += 2
        while (i < n) {
          if (slice.charCodeAt(i) === 42 && i + 1 < n && slice.charCodeAt(i + 1) === 47) {
            i += 2
            break
          }
          i++
        }
        continue
      }
    }
    if (ch === 123) {
      depth++
      if (depth === 1 || depth === 2) out += '{'
      i++
      continue
    }
    if (ch === 125) {
      if (depth === 1 || depth === 2) out += '}'
      depth = Math.max(0, depth - 1)
      i++
      continue
    }
    if (depth <= 1) out += slice.charAt(i)
    i++
  }
  return out
}

/** Extract brace-balanced object literal blocks containing a direct `tier: 'L3_legacy_ttl'` property. */
export function scanL3LegacyLimitsInFile(
  relFile: string,
  text: string,
  today: string,
): { hits: L3LimitHit[]; violations: OcpViolation[] } {
  const normFile = relFile.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!text.includes('L3_legacy_ttl')) return { hits: [], violations: [] }

  const todayMs = parseIsoDateMs(today)
  const hits: L3LimitHit[] = []
  const violations: OcpViolation[] = []

  // Collect balanced `{ ... }` spans outside comments and strings
  const stack: number[] = []
  const spans: Array<{ start: number; end: number }> = []
  const n = text.length
  let i = 0
  while (i < n) {
    const ch = text.charCodeAt(i)
    if (ch === 39 || ch === 34) {
      i++
      while (i < n) {
        const c = text.charCodeAt(i)
        if (c === 92) {
          i += 2
          continue
        }
        i++
        if (c === ch) break
      }
      continue
    }
    if (ch === 96) {
      i++
      while (i < n) {
        const c = text.charCodeAt(i)
        if (c === 92) {
          i += 2
          continue
        }
        i++
        if (c === 96) break
      }
      continue
    }
    if (ch === 47 && i + 1 < n) {
      const next = text.charCodeAt(i + 1)
      if (next === 47) {
        while (i < n && text.charCodeAt(i) !== 10) i++
        continue
      }
      if (next === 42) {
        i += 2
        while (i < n) {
          if (text.charCodeAt(i) === 42 && i + 1 < n && text.charCodeAt(i + 1) === 47) {
            i += 2
            break
          }
          i++
        }
        continue
      }
    }
    if (ch === 123) {
      stack.push(i)
    } else if (ch === 125 && stack.length > 0) {
      const start = stack.pop()!
      spans.push({ start, end: i + 1 })
    }
    i++
  }

  // Sort by source order for deterministic diagnostics
  spans.sort((a, b) => a.start - b.start)

  for (const span of spans) {
    const rawSlice = text.slice(span.start, span.end)
    if (!rawSlice.includes('L3_legacy_ttl')) continue
    const shallow = extractShallowObjectBody(rawSlice)
    const tierMatch = /(?:^|[{,\s])tier\s*:\s*['"]L3_legacy_ttl['"]/.exec(shallow)
    if (!tierMatch) continue

    const rawTierIdx = rawSlice.indexOf('L3_legacy_ttl')
    const absTierOffset = span.start + (rawTierIdx >= 0 ? rawTierIdx : 0)
    const line = lineOfOffset(text, absTierOffset)
    const idMatch = /(?:^|[{,\s])id\s*:\s*['"]([^'"]+)['"]/.exec(shallow)
    const id = idMatch?.[1] ?? '<anonymous>'
    const expMatch = /(?:^|[{,\s])expiresAfter\s*:\s*['"]([^'"]*)['"]/.exec(shallow)
    const expiresAfter = expMatch?.[1]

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
    hits.push({
      file: normFile,
      line,
      id,
      expiresAfter,
      valid: true,
      expired,
      overdueDays,
    })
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

/** Runtime helper to validate registered LimitRegistry declarations against `today`. */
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
      continue
    }
    if (expireMs < todayMs) {
      const overdueDays = Math.floor((todayMs - expireMs) / DAY_MS)
      violations.push({
        code: 'OCP-L3-EXPIRED-TTL',
        file: sourceLabel,
        detail: `L3_legacy_ttl limit "${decl.id}" expired on ${decl.expiresAfter} (${overdueDays}d overdue as of ${today})`,
      })
    }
  }
  return violations
}

export function validateMetricsRegistryYaml(
  yamlText: string,
  relPath = METRICS_REGISTRY_REL,
): { metricCount: number; violations: OcpViolation[] } {
  const violations: OcpViolation[] = []
  let parsed: unknown
  try {
    parsed = parseYaml(yamlText)
  } catch (err) {
    violations.push({
      code: 'OCP-METRICS-REGISTRY-INVALID',
      file: relPath,
      detail: `${relPath} YAML parse error: ${err instanceof Error ? err.message : String(err)}`,
    })
    return { metricCount: 0, violations }
  }

  let metrics: unknown[] | null = null
  if (Array.isArray(parsed)) {
    metrics = parsed
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    if (Array.isArray(obj.metrics)) {
      metrics = obj.metrics
    } else if (
      obj.registry &&
      typeof obj.registry === 'object' &&
      Array.isArray((obj.registry as Record<string, unknown>).metrics)
    ) {
      metrics = (obj.registry as Record<string, unknown>).metrics as unknown[]
    }
  }

  if (!metrics || metrics.length === 0) {
    violations.push({
      code: 'OCP-METRICS-REGISTRY-INVALID',
      file: relPath,
      detail: `${relPath} must contain a non-empty "metrics" array`,
    })
    return { metricCount: 0, violations }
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
    const label =
      typeof rec.id === 'string' && rec.id.trim().length > 0 ? rec.id.trim() : `metrics[${idx}]`

    for (const field of REQUIRED_METRIC_FIELDS) {
      const val = rec[field]
      if (typeof val !== 'string' || val.trim().length === 0 || PLACEHOLDER_RE.test(val.trim())) {
        violations.push({
          code: 'OCP-METRICS-MISSING-FIELD',
          file: relPath,
          detail: `${relPath} metric "${label}" is missing required non-empty "${field}"`,
        })
      }
    }

    if (typeof rec.id === 'string' && rec.id.trim().length > 0) {
      const normId = rec.id.trim()
      if (seenIds.has(normId)) {
        violations.push({
          code: 'OCP-METRICS-DUPLICATE-ID',
          file: relPath,
          detail: `${relPath} duplicate metric id "${normId}"`,
        })
      } else {
        seenIds.add(normId)
      }
    }
  }

  return { metricCount: metrics.length, violations }
}

export function validateProtocolSpec(
  markdownText: string,
  relPath = PROTOCOL_SPEC_REL,
): OcpViolation[] {
  const violations: OcpViolation[] = []
  const trimmed = markdownText.trim()
  if (trimmed.length === 0) {
    violations.push({
      code: 'OCP-PROTOCOL-SPEC-INVALID',
      file: relPath,
      detail: `${relPath} is empty`,
    })
    return violations
  }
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
  const violations: OcpViolation[] = []
  const trimmed = tsText.trim()
  if (trimmed.length === 0) {
    violations.push({
      code: 'OCP-PROTOCOL-EXPORTS-INVALID',
      file: relPath,
      detail: `${relPath} is empty`,
    })
    return violations
  }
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

  // Optional sibling artifact 1: arch/metrics-registry.yaml
  const metricsAbs = path.join(opts.root, METRICS_REGISTRY_REL)
  if (existsSync(metricsAbs)) {
    const res = validateMetricsRegistryYaml(readFileSync(metricsAbs, 'utf8'), METRICS_REGISTRY_REL)
    violations.push(...res.violations)
    artifacts.push({
      artifact: METRICS_REGISTRY_REL,
      status: res.violations.length === 0 ? 'checked' : 'invalid',
      detail:
        res.violations.length === 0
          ? `${res.metricCount} metric(s) validated`
          : `${res.violations.length} schema error(s)`,
    })
  } else if (strict) {
    violations.push({
      code: 'OCP-MISSING-ARTIFACT',
      file: METRICS_REGISTRY_REL,
      detail: `missing required Wave 0 artifact ${METRICS_REGISTRY_REL} (--strict)`,
    })
    artifacts.push({
      artifact: METRICS_REGISTRY_REL,
      status: 'missing',
      detail: 'required in --strict mode',
    })
  } else {
    artifacts.push({
      artifact: METRICS_REGISTRY_REL,
      status: 'skipped',
      detail: 'not present yet (pass --strict to require)',
    })
  }

  // Optional sibling artifact 2: docs/architecture/V6_PROTOCOL_SPEC.md
  const specAbs = path.join(opts.root, PROTOCOL_SPEC_REL)
  if (existsSync(specAbs)) {
    const errs = validateProtocolSpec(readFileSync(specAbs, 'utf8'), PROTOCOL_SPEC_REL)
    violations.push(...errs)
    artifacts.push({
      artifact: PROTOCOL_SPEC_REL,
      status: errs.length === 0 ? 'checked' : 'invalid',
      detail: errs.length === 0 ? 'valid protocol specification' : `${errs.length} spec error(s)`,
    })
  } else if (strict) {
    violations.push({
      code: 'OCP-MISSING-ARTIFACT',
      file: PROTOCOL_SPEC_REL,
      detail: `missing required Wave 0 artifact ${PROTOCOL_SPEC_REL} (--strict)`,
    })
    artifacts.push({
      artifact: PROTOCOL_SPEC_REL,
      status: 'missing',
      detail: 'required in --strict mode',
    })
  } else {
    artifacts.push({
      artifact: PROTOCOL_SPEC_REL,
      status: 'skipped',
      detail: 'not present yet (pass --strict to require)',
    })
  }

  // Optional sibling artifact 3: packages/protocol/src/ocp/index.ts
  const ocpIndexAbs = path.join(opts.root, PROTOCOL_OCP_INDEX_REL)
  if (existsSync(ocpIndexAbs)) {
    const errs = validateProtocolOcpIndex(readFileSync(ocpIndexAbs, 'utf8'), PROTOCOL_OCP_INDEX_REL)
    violations.push(...errs)
    artifacts.push({
      artifact: PROTOCOL_OCP_INDEX_REL,
      status: errs.length === 0 ? 'checked' : 'invalid',
      detail: errs.length === 0 ? 'valid L0 OCP exports' : `${errs.length} export error(s)`,
    })
  } else if (strict) {
    violations.push({
      code: 'OCP-MISSING-ARTIFACT',
      file: PROTOCOL_OCP_INDEX_REL,
      detail: `missing required Wave 0 artifact ${PROTOCOL_OCP_INDEX_REL} (--strict)`,
    })
    artifacts.push({
      artifact: PROTOCOL_OCP_INDEX_REL,
      status: 'missing',
      detail: 'required in --strict mode',
    })
  } else {
    artifacts.push({
      artifact: PROTOCOL_OCP_INDEX_REL,
      status: 'skipped',
      detail: 'not present yet (pass --strict to require)',
    })
  }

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
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  let root = defaultRoot
  let today = new Date().toISOString().slice(0, 10)
  let strict = false
  let json = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--strict') {
      strict = true
    } else if (arg === '--json') {
      json = true
    } else if (arg === '--root' && argv[i + 1]) {
      root = path.resolve(argv[++i]!)
    } else if (arg === '--today' && argv[i + 1]) {
      today = argv[++i]!
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: tsx scripts/check-ocp-protocol.ts [--root <dir>] [--today YYYY-MM-DD] [--strict] [--json]',
      )
      return { help: true as const }
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`)
    }
  }

  if (!isValidIsoDate(today)) {
    throw new Error(`invalid --today date ${JSON.stringify(today)} (expected valid YYYY-MM-DD)`)
  }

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
  if (opts.help) return 0

  const result = runOcpProtocolCheck({
    root: opts.root,
    today: opts.today,
    strict: opts.strict,
  })

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    for (const art of result.artifacts) {
      if (art.status === 'skipped') {
        console.log(`[check-ocp-protocol] skip ${art.artifact}: ${art.detail}`)
      }
    }
    if (result.violations.length > 0) {
      console.error(
        `[check-ocp-protocol] FAIL: ${result.violations.length} violation(s) (scanned ${result.scannedFiles} files in ${result.durationMs}ms, today=${result.today}):`,
      )
      for (const v of result.violations) {
        console.error(`  - [${v.code}] ${v.detail}`)
      }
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
