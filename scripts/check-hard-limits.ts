#!/usr/bin/env tsx
/**
 * OCP-01 Hard-Limit Governance Gate (`CFG-UNREGISTERED-HARD-LIMIT`).
 *
 * Fast single-pass zero-allocation top-level lexical scanner (<3s repo-wide)
 * that detects module-level hardcoded numeric limit constants:
 *   `const MAX_* / DEFAULT_MAX_* / *_MAX / *_LIMIT / *_CAP / *_TIMEOUT_MS / *_TTL_MS / *_BUDGET / *_DEPTH / *_ROWS = <number>`
 *
 * Exemptions:
 *   1. Resolving dynamically through `LimitRegistry` (e.g. `registry.resolve('<id>')`) —
 *      non-literal initializers are automatically recognized as dynamic.
 *   2. Explicit inline registration marker: `// limit-registered: <id>` on the same line or
 *      immediately preceding comment line.
 *   3. Frozen legacy inventory in `arch/hard-limits-baseline.json` (1-to-1 `file|name` ratchet;
 *      shrink-only, zero new unregistered hard limits allowed).
 *
 * Usage:
 *   npx tsx scripts/check-hard-limits.ts [--enforce] [--write-baseline] [--report-only]
 *     [--changed-only] [--base <git-ref>] [--root <dir>] [--baseline <relPath>] [--json]
 *
 * Exit codes:
 *   0 - pass (or --write-baseline / --report-only completed)
 *   1 - new unregistered hard limit outside baseline, or baseline raised vs --base
 *   2 - fail-closed usage / missing baseline / coverage error
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  checkGatewayCoverage,
  discoverPackagesProdFiles,
  statFollowSafe,
  walkDirectorySymlinkSafe,
} from './lib/prodFileDiscovery.js'

export const RULE_ID = 'CFG-UNREGISTERED-HARD-LIMIT' as const
export const BASELINE_REL_PATH = 'arch/hard-limits-baseline.json'

export const HARD_LIMIT_NAME_RE =
  /^(?:(?:DEFAULT_)?MAX_[A-Z0-9_]+|[A-Z][A-Z0-9_]*_(?:MAX|LIMIT|CAP|TIMEOUT_MS|TTL_MS|BUDGET|DEPTH|ROWS))$/

const QUICK_PRECHECK_RE =
  /(?:MAX_|_MAX\b|_LIMIT\b|_CAP\b|_TIMEOUT_MS\b|_TTL_MS\b|_BUDGET\b|_DEPTH\b|_ROWS\b)/

const CANDIDATE_DECL_RE =
  /(?:\bconst\s+|,\s*)([A-Z][A-Z0-9_]*)\s*(?:=(?!=)|:[^=;\n]*=(?!=)|:\s*\n)/g
const CONST_COMMENT_RE = /\bconst\s*\/\*/

const INLINE_REGISTERED_RE = /(?:\/\/|\/\*)\s*limit-registered:\s*([a-z][a-z0-9_.-]{1,120})\b/i

const NUMERIC_LITERAL_RE =
  /^(?:0[xX][0-9a-fA-F][0-9a-fA-F_]*|0[bB][01][01_]*|0[oO][0-7][0-7_]*|(?:[0-9][0-9_]*(?:\.[0-9_]+)?|\.[0-9][0-9_]*)(?:[eE][+-]?[0-9][0-9_]*)?)$/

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

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'else',
  'do',
  'new',
  'instanceof',
])

const NUMERIC_BINARY_OPS = new Set(['*', '/', '+', '-', '**', '<<', '>>', '>>>', '|', '&'])

export interface HardLimitFinding {
  ruleId: typeof RULE_ID
  file: string
  line: number
  name: string
  expression: string
}

export interface HardLimitsBaseline {
  schemaVersion: 1
  ruleId: typeof RULE_ID
  generatedFrom?: string
  summary: {
    totalEntries: number
    totalFiles: number
  }
  entries: Record<string, number>
}

export interface HardLimitViolation {
  kind: 'unregistered-hard-limit' | 'baseline-raised'
  ruleId: typeof RULE_ID
  file: string
  line?: number
  name?: string
  key: string
  detail: string
  fixHint: string
}

interface ExprToken {
  kind: 'ident' | 'number' | 'punct'
  text: string
  start: number
  end: number
  lineIdx: number
  hadNewlineBefore: boolean
}

export function isProductionHardLimitSource(relPosix: string): boolean {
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
  if (/^packages\/kernel\/src\/limits\//.test(norm)) return false
  if (/^packages\/protocol\/src\/ocp\//.test(norm)) return false
  if (/^packages\/[^/]+\/agent-sandbox\//.test(norm)) return false
  return !/(^|\/)agent-sandbox\/(?:platform-runtime|ccb-baseline|runtime|templates|skills)\//.test(
    norm,
  )
}

export function discoverProductionFiles(root: string): string[] {
  const pkgFiles = discoverPackagesProdFiles({
    root,
    skipDirs: SKIP_DIRS,
    includeFile: isProductionHardLimitSource,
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
        includeFile: isProductionHardLimitSource,
        out: appFiles,
        visitedDirs,
      })
    }
    for (const f of appFiles) out.add(f)
  }
  return [...out].sort()
}

function isIdentStart(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36 || ch > 127
}

function isIdentPart(ch: number): boolean {
  return isIdentStart(ch) || (ch >= 48 && ch <= 57)
}

function isDigit(ch: number): boolean {
  return ch >= 48 && ch <= 57
}

function skipWsAndComments(
  text: string,
  pos: number,
  lineIdx: number,
): { pos: number; lineIdx: number; sawNewline: boolean } {
  const n = text.length
  let i = pos
  let line = lineIdx
  let sawNewline = false
  while (i < n) {
    const ch = text.charCodeAt(i)
    if (ch === 10) {
      line++
      sawNewline = true
      i++
      continue
    }
    if (ch === 32 || ch === 9 || ch === 13 || ch === 12 || ch === 11 || ch === 0xfeff) {
      i++
      continue
    }
    if (ch === 47 && i + 1 < n) {
      const next = text.charCodeAt(i + 1)
      if (next === 47) {
        i += 2
        while (i < n && text.charCodeAt(i) !== 10) i++
        continue
      }
      if (next === 42) {
        i += 2
        while (i < n) {
          const c = text.charCodeAt(i)
          if (c === 10) {
            line++
            sawNewline = true
          }
          if (c === 42 && i + 1 < n && text.charCodeAt(i + 1) === 47) {
            i += 2
            break
          }
          i++
        }
        continue
      }
    }
    break
  }
  return { pos: i, lineIdx: line, sawNewline }
}

function isPureNumericTokenSlice(slice: readonly ExprToken[]): boolean {
  let end = slice.length
  while (end > 0) {
    if (
      end >= 2 &&
      slice[end - 2]!.kind === 'ident' &&
      (slice[end - 2]!.text === 'as' || slice[end - 2]!.text === 'satisfies') &&
      slice[end - 1]!.kind === 'ident' &&
      (slice[end - 1]!.text === 'const' || slice[end - 1]!.text === 'number')
    ) {
      end -= 2
      continue
    }
    if (slice[end - 1]!.kind === 'punct' && slice[end - 1]!.text === '!') {
      end -= 1
      continue
    }
    break
  }
  if (end === 0) return false

  let pos = 0
  const parseUnary = (): boolean => {
    while (
      pos < end &&
      slice[pos]!.kind === 'punct' &&
      (slice[pos]!.text === '+' || slice[pos]!.text === '-')
    ) {
      pos++
    }
    if (pos >= end) return false
    const tok = slice[pos]!
    if (tok.kind === 'number' && NUMERIC_LITERAL_RE.test(tok.text)) {
      pos++
      return true
    }
    if (tok.kind === 'punct' && tok.text === '(') {
      pos++
      if (!parseExpr()) return false
      if (pos >= end || slice[pos]!.kind !== 'punct' || slice[pos]!.text !== ')') return false
      pos++
      return true
    }
    return false
  }

  const parseExpr = (): boolean => {
    if (!parseUnary()) return false
    while (pos < end && slice[pos]!.kind === 'punct' && NUMERIC_BINARY_OPS.has(slice[pos]!.text)) {
      pos++
      if (!parseUnary()) return false
    }
    return true
  }

  return parseExpr() && pos === end
}

/**
 * Try reading a pure numeric constant initializer starting right after `=`.
 * Returns `null` immediately if the initializer contains non-numeric syntax (calls, objects,
 * strings, identifiers other than trailing `as const` / `as number` / `satisfies number`).
 */
function readPureNumericInitializer(
  text: string,
  startPos: number,
  startLineIdx: number,
): { tokens: ExprToken[]; endPos: number; endLineIdx: number } | null {
  const n = text.length
  const tokens: ExprToken[] = []
  let i = startPos
  let line = startLineIdx
  let paren = 0

  while (i < n) {
    const ws = skipWsAndComments(text, i, line)
    i = ws.pos
    line = ws.lineIdx
    if (i >= n) break

    const ch = text.charCodeAt(i)
    if (paren === 0) {
      if (ch === 59 || ch === 44) break // ';' or ','
      if (tokens.length > 0 && ws.sawNewline) {
        const prev = tokens[tokens.length - 1]!
        const prevIsOp = prev.kind === 'punct' && NUMERIC_BINARY_OPS.has(prev.text)
        const nextStartsOp =
          ch === 42 ||
          ch === 47 ||
          ch === 43 ||
          ch === 45 ||
          ch === 60 ||
          ch === 62 ||
          ch === 124 ||
          ch === 38
        const nextStartsCast =
          (ch === 97 && text.startsWith('as', i) && !isIdentPart(text.charCodeAt(i + 2))) ||
          (ch === 115 && text.startsWith('satisfies', i) && !isIdentPart(text.charCodeAt(i + 9)))
        if (!prevIsOp && !nextStartsOp && !nextStartsCast) break
      }
    }

    const tokStart = i
    const tokLine = line

    // Number literal
    if (isDigit(ch) || (ch === 46 && i + 1 < n && isDigit(text.charCodeAt(i + 1)))) {
      i++
      while (i < n) {
        const c = text.charCodeAt(i)
        if (isIdentPart(c) || c === 46) {
          i++
        } else if (
          (c === 43 || c === 45) &&
          i > tokStart &&
          (text.charCodeAt(i - 1) === 101 || text.charCodeAt(i - 1) === 69)
        ) {
          i++
        } else {
          break
        }
      }
      tokens.push({
        kind: 'number',
        text: text.slice(tokStart, i),
        start: tokStart,
        end: i,
        lineIdx: tokLine,
        hadNewlineBefore: ws.sawNewline,
      })
      continue
    }

    // Only allow `as`, `satisfies`, `const`, `number` as identifiers in pure numeric expressions
    if (isIdentStart(ch)) {
      i++
      while (i < n && isIdentPart(text.charCodeAt(i))) i++
      const word = text.slice(tokStart, i)
      if (word !== 'as' && word !== 'satisfies' && word !== 'const' && word !== 'number') {
        return null
      }
      tokens.push({
        kind: 'ident',
        text: word,
        start: tokStart,
        end: i,
        lineIdx: tokLine,
        hadNewlineBefore: ws.sawNewline,
      })
      continue
    }

    // Punctuators allowed in numeric expressions
    if (ch === 40) {
      paren++
      i++
      tokens.push({
        kind: 'punct',
        text: '(',
        start: tokStart,
        end: i,
        lineIdx: tokLine,
        hadNewlineBefore: ws.sawNewline,
      })
      continue
    }
    if (ch === 41) {
      if (paren === 0) return null
      paren--
      i++
      tokens.push({
        kind: 'punct',
        text: ')',
        start: tokStart,
        end: i,
        lineIdx: tokLine,
        hadNewlineBefore: ws.sawNewline,
      })
      continue
    }

    const three = text.slice(i, i + 3)
    if (three === '>>>') {
      i += 3
      tokens.push({
        kind: 'punct',
        text: three,
        start: tokStart,
        end: i,
        lineIdx: tokLine,
        hadNewlineBefore: ws.sawNewline,
      })
      continue
    }
    const two = text.slice(i, i + 2)
    if (two === '**' || two === '<<' || two === '>>') {
      i += 2
      tokens.push({
        kind: 'punct',
        text: two,
        start: tokStart,
        end: i,
        lineIdx: tokLine,
        hadNewlineBefore: ws.sawNewline,
      })
      continue
    }
    // Reject `&&`, `||`, `??`, `<=`, `>=`, `==`, `!=`, `?.` — not pure numeric
    if (
      two === '&&' ||
      two === '||' ||
      two === '??' ||
      two === '<=' ||
      two === '>=' ||
      two === '==' ||
      two === '!=' ||
      two === '?.'
    ) {
      return null
    }
    if (ch === 42 || ch === 47 || ch === 43 || ch === 45 || ch === 124 || ch === 38 || ch === 33) {
      i++
      tokens.push({
        kind: 'punct',
        text: text.charAt(tokStart),
        start: tokStart,
        end: i,
        lineIdx: tokLine,
        hadNewlineBefore: ws.sawNewline,
      })
      continue
    }

    // Any other char (quotes, template, `{`, `[`, `?`, `.`, etc.) => not a pure numeric constant
    return null
  }

  if (paren !== 0 || tokens.length === 0 || !isPureNumericTokenSlice(tokens)) return null
  // Also reject when immediately followed by `.` or `(` or `?` on the same line (e.g. `(100).toString()` or `1 ? 2 : 3`)
  const after = skipWsAndComments(text, i, line)
  if (after.pos < n && !after.sawNewline) {
    const nextCh = text.charCodeAt(after.pos)
    if (nextCh === 46 || nextCh === 63 || nextCh === 40 || nextCh === 91) return null
  }
  return { tokens, endPos: i, endLineIdx: tokens[tokens.length - 1]!.lineIdx }
}

/** Public helper for validating whether an initializer expression is a pure numeric constant. */
export function isPureNumericConstantExpr(exprText: string): boolean {
  const res = readPureNumericInitializer(exprText, 0, 0)
  if (!res) return false
  const tail = skipWsAndComments(exprText, res.endPos, res.endLineIdx)
  return tail.pos === exprText.length
}

function hasInlineRegisteredMarker(
  lines: readonly string[],
  startLineIdx: number,
  endLineIdx: number,
): boolean {
  const from = Math.max(0, startLineIdx - 1)
  const to = Math.min(lines.length - 1, endLineIdx)
  for (let i = from; i <= to; i++) {
    if (INLINE_REGISTERED_RE.test(lines[i] ?? '')) return true
  }
  return false
}

/**
 * Skip optional TypeScript type annotation `: <type>` after a declarator name, stopping at `=`.
 * Handles nested generics including `>>` and `>>>`.
 */
function skipTypeAnnotationToEquals(
  text: string,
  pos: number,
  lineIdx: number,
): { pos: number; lineIdx: number } | null {
  const n = text.length
  let i = pos
  let line = lineIdx
  let brace = 0
  let paren = 0
  let bracket = 0
  let angle = 0

  while (i < n) {
    const ws = skipWsAndComments(text, i, line)
    i = ws.pos
    line = ws.lineIdx
    if (i >= n) return null

    const ch = text.charCodeAt(i)
    if (ch === 39 || ch === 34) {
      i++
      while (i < n) {
        const c = text.charCodeAt(i)
        if (c === 92) {
          if (i + 1 < n && text.charCodeAt(i + 1) === 10) line++
          i += 2
          continue
        }
        if (c === 10) line++
        i++
        if (c === ch) break
      }
      continue
    }
    if (ch === 61) {
      // `=>` inside function type annotation is not initializer `=`
      if (i + 1 < n && text.charCodeAt(i + 1) === 62) {
        i += 2
        continue
      }
      if (brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
        return { pos: i, lineIdx: line }
      }
      i++
      continue
    }
    if (ch === 59 && brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
      return null
    }
    if (ch === 123) brace++
    else if (ch === 125) brace = Math.max(0, brace - 1)
    else if (ch === 40) paren++
    else if (ch === 41) paren = Math.max(0, paren - 1)
    else if (ch === 91) bracket++
    else if (ch === 93) bracket = Math.max(0, bracket - 1)
    else if (ch === 60) angle++
    else if (ch === 62) angle = Math.max(0, angle - 1)
    i++
  }
  return null
}

function inspectCandidateDeclarator(
  text: string,
  getLines: () => readonly string[],
  normFile: string,
  pos: number,
  lineIdx: number,
  stmtStartLineIdx: number,
  findings: HardLimitFinding[],
): void {
  const n = text.length
  const ws1 = skipWsAndComments(text, pos, lineIdx)
  let i = ws1.pos
  let line = ws1.lineIdx
  if (i >= n || !isIdentStart(text.charCodeAt(i))) return

  const nameStart = i
  const nameLine = line
  i++
  while (i < n && isIdentPart(text.charCodeAt(i))) i++
  const name = text.slice(nameStart, i)
  if (!HARD_LIMIT_NAME_RE.test(name)) return

  const ws2 = skipWsAndComments(text, i, line)
  i = ws2.pos
  line = ws2.lineIdx
  if (i >= n) return

  // Optional type annotation `: ...`
  if (text.charCodeAt(i) === 58) {
    const eq = skipTypeAnnotationToEquals(text, i + 1, line)
    if (!eq) return
    i = eq.pos
    line = eq.lineIdx
  }

  if (i >= n || text.charCodeAt(i) !== 61 || text.charCodeAt(i + 1) === 61) return
  const init = readPureNumericInitializer(text, i + 1, line)
  if (!init) return

  if (
    hasInlineRegisteredMarker(getLines(), Math.min(stmtStartLineIdx, nameLine), init.endLineIdx)
  ) {
    return
  }

  const rawExpr = text
    .slice(init.tokens[0]!.start, init.tokens[init.tokens.length - 1]!.end)
    .replace(/\s+/g, ' ')
    .trim()
  findings.push({
    ruleId: RULE_ID,
    file: normFile,
    line: nameLine + 1,
    name,
    expression: rawExpr.length > 60 ? `${rawExpr.slice(0, 57)}...` : rawExpr,
  })
}

export function scanFileHardLimits(relFile: string, text: string): HardLimitFinding[] {
  const normFile = relPosix(relFile)
  if (!text.includes('const') || !QUICK_PRECHECK_RE.test(text)) return []

  // Find the latest position where a `const <LIMIT_NAME>` (or comma-separated declarator)
  // could possibly appear so we skip lexing the rest of large files after their limit constants.
  let scanLimit = 0
  if (CONST_COMMENT_RE.test(text)) {
    scanLimit = text.length
  } else {
    CANDIDATE_DECL_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = CANDIDATE_DECL_RE.exec(text)) !== null) {
      if (HARD_LIMIT_NAME_RE.test(match[1]!)) {
        scanLimit = match.index + match[0].length
      }
    }
  }
  if (scanLimit === 0) return []

  const n = text.length
  let cachedLines: string[] | null = null
  const getLines = (): readonly string[] => {
    if (!cachedLines) cachedLines = text.split(/\r?\n/)
    return cachedLines
  }
  const findings: HardLimitFinding[] = []

  let i = 0
  let lineIdx = 0
  let braceDepth = 0
  let parenDepth = 0
  let bracketDepth = 0
  const templateBraceStack: number[] = []

  // Minimal previous-token state for regex disambiguation and statement-start detection
  let prevAllowsRegex = true
  let prevIdentStart = -1
  let prevIdentEnd = -1
  let prevIsDotOrColon = false
  let prevIsExport = false
  let prevExportLineIdx = 0
  let prevIsStmtBoundary = true
  let hadNewline = true

  // Track active top-level `const` statement so comma-separated declarators (`const A = 1, MAX_B = 2`) are also checked
  let inTopLevelConst = false
  let topLevelConstLineIdx = 0

  const scanTemplateRemainder = () => {
    while (i < n) {
      const ch = text.charCodeAt(i)
      if (ch === 92) {
        if (i + 1 < n && text.charCodeAt(i + 1) === 10) lineIdx++
        i += 2
        continue
      }
      if (ch === 10) {
        lineIdx++
        i++
        continue
      }
      if (ch === 96) {
        i++
        prevAllowsRegex = false
        prevIdentStart = -1
        prevIsDotOrColon = false
        prevIsExport = false
        prevIsStmtBoundary = false
        return
      }
      if (ch === 36 && i + 1 < n && text.charCodeAt(i + 1) === 123) {
        i += 2
        templateBraceStack.push(0)
        prevAllowsRegex = true
        prevIdentStart = -1
        prevIsDotOrColon = false
        prevIsExport = false
        prevIsStmtBoundary = false
        return
      }
      i++
    }
  }

  while (i < scanLimit) {
    const ch = text.charCodeAt(i)

    if (ch === 10) {
      lineIdx++
      hadNewline = true
      i++
      continue
    }
    if (ch === 32 || ch === 9 || ch === 13 || ch === 12 || ch === 11 || ch === 0xfeff) {
      i++
      continue
    }

    // Comments
    if (ch === 47 && i + 1 < n) {
      const next = text.charCodeAt(i + 1)
      if (next === 47) {
        i += 2
        while (i < n && text.charCodeAt(i) !== 10) i++
        continue
      }
      if (next === 42) {
        i += 2
        while (i < n) {
          const c = text.charCodeAt(i)
          if (c === 10) {
            lineIdx++
            hadNewline = true
          }
          if (c === 42 && i + 1 < n && text.charCodeAt(i + 1) === 47) {
            i += 2
            break
          }
          i++
        }
        continue
      }
    }

    const nlBefore = hadNewline
    hadNewline = false

    // Resume template literal when closing `${...}`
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
      prevAllowsRegex = false
      prevIdentStart = -1
      prevIsDotOrColon = false
      prevIsExport = false
      prevIsStmtBoundary = false
      continue
    }

    if (ch === 123 && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] =
        templateBraceStack[templateBraceStack.length - 1]! + 1
      i++
      prevAllowsRegex = true
      prevIdentStart = -1
      prevIsDotOrColon = false
      prevIsExport = false
      prevIsStmtBoundary = false
      continue
    }

    // String literals
    if (ch === 39 || ch === 34) {
      i++
      while (i < n) {
        const c = text.charCodeAt(i)
        if (c === 92) {
          if (i + 1 < n && text.charCodeAt(i + 1) === 10) lineIdx++
          i += 2
          continue
        }
        if (c === 10) {
          lineIdx++
          i++
          break
        }
        i++
        if (c === ch) break
      }
      prevAllowsRegex = false
      prevIdentStart = -1
      prevIsDotOrColon = false
      prevIsExport = false
      prevIsStmtBoundary = false
      continue
    }

    // Template literals
    if (ch === 96) {
      i++
      scanTemplateRemainder()
      continue
    }

    // Regex literals (defer identifier slice until `/` is actually seen)
    if (ch === 47) {
      const canRegex =
        prevAllowsRegex ||
        (prevIdentStart >= 0 &&
          prevIdentEnd - prevIdentStart <= 10 &&
          REGEX_PRECEDING_KEYWORDS.has(text.slice(prevIdentStart, prevIdentEnd)))
      if (canRegex) {
        let j = i + 1
        let inClass = false
        let closed = false
        while (j < n) {
          const c = text.charCodeAt(j)
          if (c === 10 || c === 13) break
          if (c === 92) {
            j += 2
            continue
          }
          if (c === 91) inClass = true
          else if (c === 93) inClass = false
          else if (c === 47 && !inClass) {
            j++
            while (j < n && isIdentPart(text.charCodeAt(j))) j++
            closed = true
            break
          }
          j++
        }
        if (closed) {
          i = j
          prevAllowsRegex = false
          prevIdentStart = -1
          prevIsDotOrColon = false
          prevIsExport = false
          prevIsStmtBoundary = false
          continue
        }
      }
    }

    // Identifiers / keywords
    if (isIdentStart(ch)) {
      const start = i
      const startLine = lineIdx
      i++
      while (i < n && isIdentPart(text.charCodeAt(i))) i++
      const len = i - start

      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        if (ch === 99 && len === 5 && text.startsWith('const', start)) {
          const prevIsAs =
            prevIdentStart >= 0 &&
            prevIdentEnd - prevIdentStart === 2 &&
            text.charCodeAt(prevIdentStart) === 97 &&
            text.charCodeAt(prevIdentStart + 1) === 115
          const isTopLevelStmtStart =
            prevIsExport || prevIsStmtBoundary || (nlBefore && !prevIsDotOrColon && !prevIsAs)
          if (isTopLevelStmtStart) {
            inTopLevelConst = true
            topLevelConstLineIdx = prevIsExport ? prevExportLineIdx : startLine
            inspectCandidateDeclarator(
              text,
              getLines,
              normFile,
              i,
              lineIdx,
              topLevelConstLineIdx,
              findings,
            )
          }
          prevAllowsRegex = false
          prevIdentStart = start
          prevIdentEnd = i
          prevIsDotOrColon = false
          prevIsExport = false
          prevIsStmtBoundary = false
          continue
        }
        if (ch === 101 && len === 6 && text.startsWith('export', start)) {
          inTopLevelConst = false
          prevIsExport = true
          prevExportLineIdx = startLine
          prevAllowsRegex = false
          prevIdentStart = start
          prevIdentEnd = i
          prevIsDotOrColon = false
          prevIsStmtBoundary = false
          continue
        }
        if (
          nlBefore &&
          inTopLevelConst &&
          ((ch === 105 &&
            (text.startsWith('import', start) || text.startsWith('interface', start))) ||
            (ch === 102 && text.startsWith('function', start)) ||
            (ch === 99 && text.startsWith('class', start)) ||
            (ch === 116 && text.startsWith('type', start)) ||
            (ch === 108 && text.startsWith('let', start)) ||
            (ch === 118 && text.startsWith('var', start)) ||
            (ch === 114 && text.startsWith('return', start)) ||
            (ch === 97 && text.startsWith('async', start)))
        ) {
          inTopLevelConst = false
        }
      }

      prevAllowsRegex = false
      prevIdentStart = start
      prevIdentEnd = i
      prevIsDotOrColon = false
      prevIsExport = false
      prevIsStmtBoundary = false
      continue
    }

    // Numbers
    if (isDigit(ch)) {
      i++
      while (i < n) {
        const c = text.charCodeAt(i)
        if (isIdentPart(c) || c === 46) i++
        else break
      }
      prevAllowsRegex = false
      prevIdentStart = -1
      prevIsDotOrColon = false
      prevIsExport = false
      prevIsStmtBoundary = false
      continue
    }

    // Punctuators & nesting
    prevIdentStart = -1
    if (ch === 123) {
      braceDepth++
      prevAllowsRegex = true
      prevIsStmtBoundary = false
    } else if (ch === 125) {
      braceDepth = Math.max(0, braceDepth - 1)
      prevAllowsRegex = true
      prevIsStmtBoundary = braceDepth === 0
    } else if (ch === 40) {
      parenDepth++
      prevAllowsRegex = true
      prevIsStmtBoundary = false
    } else if (ch === 41) {
      parenDepth = Math.max(0, parenDepth - 1)
      prevAllowsRegex = false
      prevIsStmtBoundary = false
    } else if (ch === 91) {
      bracketDepth++
      prevAllowsRegex = true
      prevIsStmtBoundary = false
    } else if (ch === 93) {
      bracketDepth = Math.max(0, bracketDepth - 1)
      prevAllowsRegex = false
      prevIsStmtBoundary = false
    } else if (ch === 59) {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        inTopLevelConst = false
      }
      prevAllowsRegex = true
      prevIsStmtBoundary = true
    } else if (ch === 44) {
      if (inTopLevelConst && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        inspectCandidateDeclarator(
          text,
          getLines,
          normFile,
          i + 1,
          lineIdx,
          topLevelConstLineIdx,
          findings,
        )
      }
      prevAllowsRegex = true
      prevIsStmtBoundary = false
    } else {
      prevAllowsRegex =
        ch === 58 ||
        ch === 61 ||
        ch === 33 ||
        ch === 38 ||
        ch === 124 ||
        ch === 63 ||
        ch === 43 ||
        ch === 45 ||
        ch === 42 ||
        ch === 47 ||
        ch === 37 ||
        ch === 94 ||
        ch === 126 ||
        ch === 60 ||
        ch === 62
      prevIsStmtBoundary = false
    }

    prevIsDotOrColon = ch === 46 || ch === 58
    prevIsExport = false
    i++
  }

  return findings
}

function relPosix(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function buildHardLimitsBaseline(
  findings: readonly HardLimitFinding[],
  generatedFrom?: string,
): HardLimitsBaseline {
  const entries: Record<string, number> = {}
  const files = new Set<string>()
  for (const f of findings) {
    const key = `${f.file}|${f.name}`
    entries[key] = (entries[key] ?? 0) + 1
    files.add(f.file)
  }
  const sortedEntries = Object.fromEntries(
    Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )
  return {
    schemaVersion: 1,
    ruleId: RULE_ID,
    ...(generatedFrom ? { generatedFrom } : {}),
    summary: {
      totalEntries: Object.keys(sortedEntries).length,
      totalFiles: files.size,
    },
    entries: sortedEntries,
  }
}

export function parseHardLimitsBaseline(raw: unknown): HardLimitsBaseline {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('hard-limits baseline must be a JSON object')
  }
  const obj = raw as Partial<HardLimitsBaseline>
  if (
    obj.schemaVersion !== 1 ||
    typeof obj.entries !== 'object' ||
    obj.entries === null ||
    Array.isArray(obj.entries)
  ) {
    throw new Error('hard-limits baseline requires schemaVersion=1 and entries map')
  }
  const files = new Set<string>()
  for (const [k, v] of Object.entries(obj.entries)) {
    const pipe = k.lastIndexOf('|')
    if (pipe <= 0 || pipe === k.length - 1) {
      throw new Error(`invalid baseline key "${k}" (expected "<file>|<CONST_NAME>")`)
    }
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
      throw new Error(`invalid baseline count for "${k}": ${String(v)}`)
    }
    files.add(k.slice(0, pipe))
  }
  return {
    schemaVersion: 1,
    ruleId: RULE_ID,
    ...(typeof obj.generatedFrom === 'string' ? { generatedFrom: obj.generatedFrom } : {}),
    summary: {
      totalEntries: Object.keys(obj.entries).length,
      totalFiles: files.size,
    },
    entries: obj.entries,
  }
}

export function evaluateHardLimits(
  findings: readonly HardLimitFinding[],
  baseline: HardLimitsBaseline,
): HardLimitViolation[] {
  const violations: HardLimitViolation[] = []
  const seenCount = new Map<string, number>()

  for (const f of findings) {
    const key = `${f.file}|${f.name}`
    const count = (seenCount.get(key) ?? 0) + 1
    seenCount.set(key, count)
    const allowed = baseline.entries[key] ?? 0
    if (count > allowed) {
      violations.push({
        kind: 'unregistered-hard-limit',
        ruleId: RULE_ID,
        file: f.file,
        line: f.line,
        name: f.name,
        key,
        detail: `${f.file}:${f.line} [${RULE_ID}] unregistered hardcoded limit "${f.name} = ${f.expression}" not in ${BASELINE_REL_PATH}`,
        fixHint:
          'Register via LimitRegistry (@openclaude/kernel) using registry.resolve("<id>") or annotate with "// limit-registered: <id>"',
      })
    }
  }

  return violations
}

export function compareHardLimitsBaselines(
  base: HardLimitsBaseline,
  head: HardLimitsBaseline,
): HardLimitViolation[] {
  const violations: HardLimitViolation[] = []
  for (const [key, headVal] of Object.entries(head.entries)) {
    const baseVal = base.entries[key] ?? 0
    if (headVal > baseVal) {
      const pipe = key.lastIndexOf('|')
      const file = pipe > 0 ? key.slice(0, pipe) : BASELINE_REL_PATH
      const name = pipe > 0 ? key.slice(pipe + 1) : key
      violations.push({
        kind: 'baseline-raised',
        ruleId: RULE_ID,
        file,
        name,
        key,
        detail: `${BASELINE_REL_PATH} raised for "${key}" (${baseVal} -> ${headVal})`,
        fixHint:
          'arch/hard-limits-baseline.json is shrink-only; register new limits via LimitRegistry instead of adding baseline entries',
      })
    }
  }
  return violations
}

function runGit(root: string, args: readonly string[]): { ok: boolean; stdout: string } {
  const res = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  })
  return { ok: res.status === 0, stdout: res.stdout ?? '' }
}

function readGitHeadShort(root: string): string | undefined {
  const r = runGit(root, ['rev-parse', '--short', 'HEAD'])
  const sha = r.stdout.trim()
  return r.ok && sha.length >= 7 ? sha : undefined
}

function readGitFile(root: string, ref: string, relPath: string): string | null {
  const r = runGit(root, ['show', `${ref}:${relPath}`])
  return r.ok ? r.stdout : null
}

export function discoverChangedProductionFiles(root: string, baseRef?: string): string[] {
  const files = new Set<string>()
  const addLines = (stdout: string) => {
    for (const rawLine of stdout.split(/\r?\n/)) {
      const norm = relPosix(rawLine.trim())
      if (!norm) continue
      if (isProductionHardLimitSource(norm) && existsSync(path.join(root, norm))) {
        files.add(norm)
      }
    }
  }

  if (baseRef) {
    const threeDot = runGit(root, [
      'diff',
      '--name-only',
      '--diff-filter=ACMR',
      `${baseRef}...HEAD`,
    ])
    if (threeDot.ok) {
      addLines(threeDot.stdout)
    } else {
      const twoDot = runGit(root, ['diff', '--name-only', '--diff-filter=ACMR', baseRef])
      if (twoDot.ok) addLines(twoDot.stdout)
    }
    const wtVsHead = runGit(root, ['diff', '--name-only', '--diff-filter=ACMR', 'HEAD'])
    if (wtVsHead.ok) addLines(wtVsHead.stdout)
  } else {
    const wt = runGit(root, ['diff', '--name-only', '--diff-filter=ACMR', 'HEAD'])
    if (wt.ok) addLines(wt.stdout)
  }

  const untracked = runGit(root, ['ls-files', '--others', '--exclude-standard'])
  if (untracked.ok) addLines(untracked.stdout)

  return [...files].sort()
}

function parseArgs(argv: readonly string[]) {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  let root = defaultRoot
  let baselineRel = BASELINE_REL_PATH
  let writeBaseline = false
  let enforce = true
  let reportOnly = false
  let changedOnly = false
  let baseRef: string | undefined
  let json = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--write-baseline') {
      writeBaseline = true
      enforce = false
    } else if (arg === '--enforce') {
      enforce = true
      reportOnly = false
    } else if (arg === '--report-only') {
      reportOnly = true
      enforce = false
    } else if (arg === '--changed-only') {
      changedOnly = true
    } else if (arg === '--json') {
      json = true
    } else if (arg === '--root' && argv[i + 1]) {
      root = path.resolve(argv[++i]!)
    } else if (arg === '--baseline' && argv[i + 1]) {
      baselineRel = argv[++i]!
    } else if (arg === '--base' && argv[i + 1]) {
      baseRef = argv[++i]!
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: tsx scripts/check-hard-limits.ts [--enforce] [--write-baseline] [--report-only] [--changed-only] [--base <ref>] [--root <dir>] [--baseline <rel>] [--json]',
      )
      return { help: true as const }
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`)
    }
  }

  return {
    help: false as const,
    root,
    baselineRel,
    writeBaseline,
    enforce,
    reportOnly,
    changedOnly,
    baseRef,
    json,
  }
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const t0 = performance.now()
  let opts: ReturnType<typeof parseArgs>
  try {
    opts = parseArgs(argv)
  } catch (err) {
    console.error(`[${RULE_ID}] ERROR: ${err instanceof Error ? err.message : String(err)}`)
    return 2
  }
  if (opts.help) return 0

  const files =
    opts.changedOnly && !opts.writeBaseline
      ? discoverChangedProductionFiles(opts.root, opts.baseRef)
      : discoverProductionFiles(opts.root)

  if (!opts.changedOnly) {
    const coverageErr = checkGatewayCoverage(opts.root, files)
    if (coverageErr) {
      console.error(`[${RULE_ID}] ERROR: ${coverageErr}`)
      return 2
    }
  }

  const findings: HardLimitFinding[] = []
  for (const rel of files) {
    let text: string
    try {
      text = readFileSync(path.join(opts.root, rel), 'utf8')
    } catch {
      continue
    }
    const hits = scanFileHardLimits(rel, text)
    for (const h of hits) findings.push(h)
  }

  const baselineAbs = path.join(opts.root, opts.baselineRel)
  const durationMs = Math.round(performance.now() - t0)

  if (opts.writeBaseline) {
    const baseline = buildHardLimitsBaseline(findings, readGitHeadShort(opts.root))
    mkdirSync(path.dirname(baselineAbs), { recursive: true })
    writeFileSync(baselineAbs, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8')
    if (opts.json) {
      console.log(
        JSON.stringify({
          mode: 'write-baseline',
          ruleId: RULE_ID,
          scannedFiles: files.length,
          totalEntries: baseline.summary.totalEntries,
          totalFiles: baseline.summary.totalFiles,
          baselinePath: opts.baselineRel,
          durationMs,
        }),
      )
    } else {
      console.log(
        `[${RULE_ID}] wrote ${opts.baselineRel}: ${baseline.summary.totalEntries} hard limits across ${baseline.summary.totalFiles} files (scanned ${files.length} files in ${durationMs}ms)`,
      )
    }
    return 0
  }

  if (opts.reportOnly) {
    if (opts.json) {
      console.log(
        JSON.stringify({
          mode: 'report-only',
          ruleId: RULE_ID,
          scannedFiles: files.length,
          findingsCount: findings.length,
          durationMs,
          findings,
        }),
      )
    } else {
      console.log(
        `[${RULE_ID}] REPORT: ${findings.length} hard limits across ${files.length} scanned files (${durationMs}ms)`,
      )
      for (const f of findings) {
        console.log(`  ${f.file}:${f.line} ${f.name} = ${f.expression}`)
      }
    }
    return 0
  }

  if (!existsSync(baselineAbs)) {
    console.error(
      `[${RULE_ID}] ERROR: missing baseline file ${opts.baselineRel}. Run with --write-baseline first.`,
    )
    return 2
  }

  let baseline: HardLimitsBaseline
  try {
    baseline = parseHardLimitsBaseline(JSON.parse(readFileSync(baselineAbs, 'utf8')))
  } catch (err) {
    console.error(
      `[${RULE_ID}] ERROR: invalid baseline ${opts.baselineRel}: ${err instanceof Error ? err.message : String(err)}`,
    )
    return 2
  }

  const violations = evaluateHardLimits(findings, baseline)

  if (opts.baseRef) {
    const baseText = readGitFile(opts.root, opts.baseRef, relPosix(opts.baselineRel))
    if (baseText !== null) {
      try {
        const baseBaseline = parseHardLimitsBaseline(JSON.parse(baseText))
        violations.push(...compareHardLimitsBaselines(baseBaseline, baseline))
      } catch {
        // Ignore unparseable historical baseline before schema v1
      }
    }
  }

  if (opts.json) {
    console.log(
      JSON.stringify({
        mode: opts.changedOnly ? 'enforce-changed-only' : 'enforce',
        ruleId: RULE_ID,
        ok: violations.length === 0,
        scannedFiles: files.length,
        findingsCount: findings.length,
        baselineEntries: baseline.summary.totalEntries,
        violationsCount: violations.length,
        durationMs,
        violations,
      }),
    )
  } else if (violations.length > 0) {
    console.error(
      `[${RULE_ID}] FAIL: ${violations.length} unregistered hard-limit violation(s) (scanned ${files.length} files in ${durationMs}ms):`,
    )
    for (const v of violations) {
      console.error(`  - ${v.detail}`)
      console.error(`    fix: ${v.fixHint}`)
    }
  } else {
    console.log(
      `[${RULE_ID}] PASS: 0 new unregistered hard limits (checked ${files.length} files, ${findings.length} legacy baseline hits / ${baseline.summary.totalEntries} baseline cap, ${durationMs}ms)`,
    )
  }

  return violations.length === 0 ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main())
}
