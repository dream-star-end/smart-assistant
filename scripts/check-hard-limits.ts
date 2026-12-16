#!/usr/bin/env tsx
/**
 * OCP-01 Hard-Limit Governance Gate (`CFG-UNREGISTERED-HARD-LIMIT`).
 *
 * Fast single-pass lexical top-level scanner (<3s repo-wide) detecting module-level
 * hardcoded numeric limit constants (`const MAX_* / DEFAULT_MAX_* / *_MAX / *_LIMIT /
 * *_CAP / *_TIMEOUT_MS / *_TTL_MS / *_BUDGET / *_DEPTH / *_ROWS = <number>`).
 *
 * Exemptions: dynamic `LimitRegistry` resolution, inline `// limit-registered: <id>`,
 * and frozen shrink-only legacy entries in `arch/hard-limits-baseline.json` (`file|name`).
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
const NUMERIC_BIN_OP_RE = /^(?:\*\*|>>>|<<|>>|[*/+\-|&])$/
const EXPR_TOKEN_RE =
  /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:[0-9][0-9_]*(?:\.[0-9_]+)?|\.[0-9][0-9_]*)(?:[eE][+-]?[0-9_]+)?|\*\*|>>>|<<|>>|&&|\|\||\?\?|<=|>=|==|!=|\?\.|[()+\-*/|&!]|(?:as|satisfies|const|number)\b)/
const WS_COMMENT_RE = /(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/y
const QUOTED_RE = /'(?:\\[\s\S]|[^'\\\n])*'?|"(?:\\[\s\S]|[^"\\\n])*"?/y
const REGEX_LIT_RE = /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\r\n])*\]|[^/\\\r\n[])+\/[a-zA-Z]*/y
const TPL_CHUNK_RE = /(?:\\[\s\S]|[^\\`$]|\$(?!\{))*/y

const DISALLOWED_OPS = new Set(['&&', '||', '??', '<=', '>=', '==', '!=', '?.'])
const SKIP_DIRS = new Set(
  'node_modules dist dist-types build coverage .git .vite .cache generated __tests__ __smoke__ test tests browser-tests evals fixtures __fixtures__ __snapshots__ vendor'.split(
    ' ',
  ),
)
const REGEX_PRECEDING_KW = new Set(
  'return case throw in of typeof void delete await yield else do new instanceof'.split(' '),
)
const STMT_BREAK_KW = new Set(
  'import interface function class type let var return async'.split(' '),
)
const ALLOWS_REGEX_CODES = new Set(':=!&|?+-*/%^~<>'.split('').map((c) => c.charCodeAt(0)))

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
  summary: { totalEntries: number; totalFiles: number }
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

const relPosix = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '')
const isIdentStart = (ch: number) =>
  (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36 || ch > 127
const isIdentPart = (ch: number) => isIdentStart(ch) || (ch >= 48 && ch <= 57)
const isDigit = (ch: number) => ch >= 48 && ch <= 57

function countNewlines(s: string): number {
  let n = 0
  for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) n++
  return n
}

const EXCLUDE_PATH_RE =
  /(?:(^|\/)(?:node_modules|dist|dist-types|build|coverage|generated|__tests__|__smoke__|test|tests|browser-tests|evals|fixtures|__fixtures__|__snapshots__|vendor)\/|^(?:claude-code-best|packages\/kernel\/src\/limits|packages\/protocol\/src\/ocp|packages\/[^/]+\/agent-sandbox)\/|(^|\/)agent-sandbox\/(?:platform-runtime|ccb-baseline|runtime|templates|skills)\/)/

export function isProductionHardLimitSource(rel: string): boolean {
  const norm = relPosix(rel)
  if (!/\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(norm) || /\.d\.ts$/.test(norm)) return false
  if (/\.(?:test|spec|integ\.test|node-test)\.[cm]?[jt]sx?$/.test(norm)) return false
  return !EXCLUDE_PATH_RE.test(norm)
}

export function discoverProductionFiles(root: string): string[] {
  const opts = { root, skipDirs: SKIP_DIRS, includeFile: isProductionHardLimitSource }
  const out = new Set<string>(discoverPackagesProdFiles({ ...opts, fallbackRootSrc: true }))
  const appsRoot = path.join(root, 'apps')
  if (statFollowSafe(appsRoot)?.isDirectory()) {
    const visitedDirs = new Set<string>()
    const appFiles: string[] = []
    for (const app of readdirSync(appsRoot, { withFileTypes: true })) {
      if (
        app.isDirectory() ||
        (app.isSymbolicLink() && statFollowSafe(path.join(appsRoot, app.name))?.isDirectory())
      ) {
        walkDirectorySymlinkSafe({
          ...opts,
          relDir: `apps/${app.name}/src`,
          out: appFiles,
          visitedDirs,
        })
      }
    }
    for (const f of appFiles) out.add(f)
  }
  return [...out].sort()
}

function skipWsAndComments(text: string, pos: number, lineIdx: number) {
  WS_COMMENT_RE.lastIndex = pos
  const matched = WS_COMMENT_RE.exec(text)?.[0] ?? ''
  const nl = matched.includes('\n') ? countNewlines(matched) : 0
  return { pos: pos + matched.length, lineIdx: lineIdx + nl, sawNewline: nl > 0 }
}

function skipQuoted(text: string, pos: number, lineIdx: number) {
  QUOTED_RE.lastIndex = pos
  const s = QUOTED_RE.exec(text)?.[0]
  if (!s) return { pos: pos + 1, lineIdx }
  return { pos: pos + s.length, lineIdx: lineIdx + (s.includes('\n') ? countNewlines(s) : 0) }
}

function isPureNumericTokens(tokens: readonly string[]): boolean {
  let end = tokens.length
  while (end > 0) {
    const prev = tokens[end - 2]
    const last = tokens[end - 1]!
    if (
      end >= 2 &&
      (prev === 'as' || prev === 'satisfies') &&
      (last === 'const' || last === 'number')
    ) {
      end -= 2
    } else if (last === '!') end -= 1
    else break
  }
  if (end === 0) return false
  let pos = 0
  const parseUnary = (): boolean => {
    while (pos < end && (tokens[pos] === '+' || tokens[pos] === '-')) pos++
    if (pos >= end) return false
    if (NUMERIC_LITERAL_RE.test(tokens[pos]!)) return Boolean(++pos)
    if (tokens[pos] !== '(') return false
    pos++
    if (!parseExpr() || pos >= end || tokens[pos] !== ')') return false
    pos++
    return true
  }
  const parseExpr = (): boolean => {
    if (!parseUnary()) return false
    while (pos < end && NUMERIC_BIN_OP_RE.test(tokens[pos]!)) {
      pos++
      if (!parseUnary()) return false
    }
    return true
  }
  return parseExpr() && pos === end
}

function readPureNumericInit(text: string, startPos: number, startLine: number) {
  const n = text.length
  const tokens: string[] = []
  let i = startPos
  let line = startLine
  let paren = 0
  let firstStart = -1
  let lastEnd = -1
  let lastLine = startLine

  while (i < n) {
    const ws = skipWsAndComments(text, i, line)
    i = ws.pos
    line = ws.lineIdx
    if (i >= n) break
    const ch = text.charCodeAt(i)
    if (paren === 0) {
      if (ch === 59 || ch === 44) break
      if (tokens.length > 0 && ws.sawNewline) {
        const prev = tokens[tokens.length - 1]!
        const nextCast =
          (ch === 97 && text.startsWith('as', i) && !isIdentPart(text.charCodeAt(i + 2))) ||
          (ch === 115 && text.startsWith('satisfies', i) && !isIdentPart(text.charCodeAt(i + 9)))
        if (!NUMERIC_BIN_OP_RE.test(prev) && !'*/+-<>|&'.includes(text.charAt(i)) && !nextCast) {
          break
        }
      }
    }
    const m = EXPR_TOKEN_RE.exec(text.slice(i, i + 64))
    if (!m || DISALLOWED_OPS.has(m[0]!)) return null
    const tok = m[0]!
    if (tok === '(') paren++
    else if (tok === ')') {
      if (paren === 0) return null
      paren--
    }
    if (firstStart < 0) firstStart = i
    i += tok.length
    lastEnd = i
    lastLine = line
    tokens.push(tok)
  }

  if (paren !== 0 || tokens.length === 0 || !isPureNumericTokens(tokens)) return null
  const after = skipWsAndComments(text, i, line)
  if (after.pos < n && !after.sawNewline && '.?(['.includes(text.charAt(after.pos))) return null
  return { firstStart, lastEnd, endPos: i, endLineIdx: lastLine }
}

/** Public helper for validating whether an initializer expression is a pure numeric constant. */
export function isPureNumericConstantExpr(exprText: string): boolean {
  const res = readPureNumericInit(exprText, 0, 0)
  return (
    res !== null && skipWsAndComments(exprText, res.endPos, res.endLineIdx).pos === exprText.length
  )
}

function skipTypeToEquals(text: string, pos: number, lineIdx: number) {
  const n = text.length
  const d = [0, 0, 0, 0] // {}, (), [], <>
  let i = pos
  let line = lineIdx
  while (i < n) {
    ;({ pos: i, lineIdx: line } = skipWsAndComments(text, i, line))
    if (i >= n) return null
    const ch = text.charCodeAt(i)
    if (ch === 39 || ch === 34) {
      ;({ pos: i, lineIdx: line } = skipQuoted(text, i, line))
      continue
    }
    if (ch === 61 && text.charCodeAt(i + 1) === 62) {
      i += 2
      continue
    }
    const flat = (d[0]! | d[1]! | d[2]! | d[3]!) === 0
    if (flat && ch === 61) return { pos: i, lineIdx: line }
    if (flat && ch === 59) return null
    const open = '{([<'.indexOf(text.charAt(i))
    const close = '})]>'.indexOf(text.charAt(i))
    if (open >= 0) d[open] = d[open]! + 1
    else if (close >= 0) d[close] = Math.max(0, d[close]! - 1)
    i++
  }
  return null
}

function inspectCandidate(
  text: string,
  getLines: () => readonly string[],
  normFile: string,
  pos: number,
  lineIdx: number,
  stmtStartLine: number,
  findings: HardLimitFinding[],
): void {
  const n = text.length
  let { pos: i, lineIdx: line } = skipWsAndComments(text, pos, lineIdx)
  if (i >= n || !isIdentStart(text.charCodeAt(i))) return
  const nameStart = i
  const nameLine = line
  while (i < n && isIdentPart(text.charCodeAt(i))) i++
  const name = text.slice(nameStart, i)
  if (!HARD_LIMIT_NAME_RE.test(name)) return
  ;({ pos: i, lineIdx: line } = skipWsAndComments(text, i, line))
  if (i < n && text.charCodeAt(i) === 58) {
    const eq = skipTypeToEquals(text, i + 1, line)
    if (!eq) return
    ;({ pos: i, lineIdx: line } = eq)
  }
  if (i >= n || text.charCodeAt(i) !== 61 || text.charCodeAt(i + 1) === 61) return
  const init = readPureNumericInit(text, i + 1, line)
  if (!init) return

  const lines = getLines()
  for (
    let idx = Math.max(0, Math.min(stmtStartLine, nameLine) - 1);
    idx <= Math.min(lines.length - 1, init.endLineIdx);
    idx++
  ) {
    if (INLINE_REGISTERED_RE.test(lines[idx] ?? '')) return
  }

  const rawExpr = text.slice(init.firstStart, init.lastEnd).replace(/\s+/g, ' ').trim()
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

  let scanLimit = CONST_COMMENT_RE.test(text) ? text.length : 0
  if (scanLimit === 0) {
    CANDIDATE_DECL_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = CANDIDATE_DECL_RE.exec(text)) !== null) {
      if (HARD_LIMIT_NAME_RE.test(m[1]!)) scanLimit = m.index + m[0].length
    }
  }
  if (scanLimit === 0) return []

  const n = text.length
  let cachedLines: string[] | null = null
  const getLines = (): readonly string[] => (cachedLines ??= text.split(/\r?\n/))
  const findings: HardLimitFinding[] = []
  const tplStack: number[] = []
  const st = {
    i: 0,
    lineIdx: 0,
    brace: 0,
    paren: 0,
    bracket: 0,
    prevRe: true,
    idStart: -1,
    idEnd: -1,
    dotColon: false,
    exp: false,
    expLine: 0,
    boundary: true,
    nl: true,
    inConst: false,
    constLine: 0,
  }

  const setNonIdent = (re: boolean, boundary = false, dotColon = false) => {
    st.prevRe = re
    st.idStart = -1
    st.dotColon = dotColon
    st.exp = false
    st.boundary = boundary
  }

  const scanTemplateRest = () => {
    TPL_CHUNK_RE.lastIndex = st.i
    const chunk = TPL_CHUNK_RE.exec(text)?.[0] ?? ''
    if (chunk.includes('\n')) st.lineIdx += countNewlines(chunk)
    st.i += chunk.length
    if (text.charCodeAt(st.i) === 96) {
      st.i++
      setNonIdent(false)
    } else if (text.charCodeAt(st.i) === 36 && text.charCodeAt(st.i + 1) === 123) {
      st.i += 2
      tplStack.push(0)
      setNonIdent(true)
    }
  }

  while (st.i < scanLimit) {
    const ch = text.charCodeAt(st.i)
    if (
      ch <= 32 ||
      ch === 0xfeff ||
      (ch === 47 && (text.charCodeAt(st.i + 1) === 47 || text.charCodeAt(st.i + 1) === 42))
    ) {
      const ws = skipWsAndComments(text, st.i, st.lineIdx)
      st.i = ws.pos
      st.lineIdx = ws.lineIdx
      if (ws.sawNewline) st.nl = true
      continue
    }

    const nlBefore = st.nl
    st.nl = false

    if (tplStack.length > 0 && (ch === 125 || ch === 123)) {
      const top = tplStack[tplStack.length - 1]!
      if (ch === 125 && top === 0) {
        tplStack.pop()
        st.i++
        scanTemplateRest()
      } else {
        tplStack[tplStack.length - 1] = ch === 123 ? top + 1 : top - 1
        st.i++
        setNonIdent(ch === 123)
      }
      continue
    }
    if (ch === 39 || ch === 34) {
      const q = skipQuoted(text, st.i, st.lineIdx)
      st.i = q.pos
      st.lineIdx = q.lineIdx
      setNonIdent(false)
      continue
    }
    if (ch === 96) {
      st.i++
      scanTemplateRest()
      continue
    }
    if (ch === 47) {
      const canRe =
        st.prevRe ||
        (st.idStart >= 0 &&
          st.idEnd - st.idStart <= 10 &&
          REGEX_PRECEDING_KW.has(text.slice(st.idStart, st.idEnd)))
      if (canRe) {
        REGEX_LIT_RE.lastIndex = st.i
        const rm = REGEX_LIT_RE.exec(text)
        if (rm) {
          st.i += rm[0]!.length
          setNonIdent(false)
          continue
        }
      }
    }

    if (isIdentStart(ch)) {
      const start = st.i
      const startLine = st.lineIdx
      while (st.i < n && isIdentPart(text.charCodeAt(st.i))) st.i++
      const len = st.i - start
      let nextExport = false
      if ((st.brace | st.paren | st.bracket) === 0) {
        if (ch === 99 && len === 5 && text.startsWith('const', start)) {
          const prevIsAs =
            st.idStart >= 0 &&
            st.idEnd - st.idStart === 2 &&
            text.charCodeAt(st.idStart) === 97 &&
            text.charCodeAt(st.idStart + 1) === 115
          if (st.exp || st.boundary || (nlBefore && !st.dotColon && !prevIsAs)) {
            st.inConst = true
            st.constLine = st.exp ? st.expLine : startLine
            inspectCandidate(text, getLines, normFile, st.i, st.lineIdx, st.constLine, findings)
          }
        } else if (ch === 101 && len === 6 && text.startsWith('export', start)) {
          st.inConst = false
          nextExport = true
          st.expLine = startLine
        } else if (
          nlBefore &&
          st.inConst &&
          len <= 9 &&
          STMT_BREAK_KW.has(text.slice(start, st.i))
        ) {
          st.inConst = false
        }
      }
      st.prevRe = false
      st.idStart = start
      st.idEnd = st.i
      st.dotColon = false
      st.exp = nextExport
      st.boundary = false
      continue
    }

    if (isDigit(ch)) {
      while (st.i < n && (isIdentPart(text.charCodeAt(st.i)) || text.charCodeAt(st.i) === 46))
        st.i++
      setNonIdent(false)
      continue
    }

    if (ch === 123) {
      st.brace++
      setNonIdent(true)
    } else if (ch === 125) {
      st.brace = Math.max(0, st.brace - 1)
      setNonIdent(true, st.brace === 0)
    } else if (ch === 40 || ch === 91) {
      if (ch === 40) st.paren++
      else st.bracket++
      setNonIdent(true)
    } else if (ch === 41 || ch === 93) {
      if (ch === 41) st.paren = Math.max(0, st.paren - 1)
      else st.bracket = Math.max(0, st.bracket - 1)
      setNonIdent(false)
    } else if (ch === 59) {
      if ((st.brace | st.paren | st.bracket) === 0) st.inConst = false
      setNonIdent(true, true)
    } else if (ch === 44) {
      if (st.inConst && (st.brace | st.paren | st.bracket) === 0) {
        inspectCandidate(text, getLines, normFile, st.i + 1, st.lineIdx, st.constLine, findings)
      }
      setNonIdent(true)
    } else {
      setNonIdent(ALLOWS_REGEX_CODES.has(ch), false, ch === 46 || ch === 58)
    }
    st.i++
  }
  return findings
}

const makeBaseline = (
  entries: Record<string, number>,
  filesCount: number,
  generatedFrom?: string,
): HardLimitsBaseline => ({
  schemaVersion: 1,
  ruleId: RULE_ID,
  ...(generatedFrom ? { generatedFrom } : {}),
  summary: { totalEntries: Object.keys(entries).length, totalFiles: filesCount },
  entries,
})

export function buildHardLimitsBaseline(
  findings: readonly HardLimitFinding[],
  generatedFrom?: string,
): HardLimitsBaseline {
  const entries: Record<string, number> = {}
  const files = new Set<string>()
  for (const f of findings) {
    entries[`${f.file}|${f.name}`] = (entries[`${f.file}|${f.name}`] ?? 0) + 1
    files.add(f.file)
  }
  const sorted = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : 1)))
  return makeBaseline(sorted, files.size, generatedFrom)
}

export function parseHardLimitsBaseline(raw: unknown): HardLimitsBaseline {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Partial<HardLimitsBaseline>)
      : null
  if (!obj) throw new Error('hard-limits baseline must be a JSON object')
  if (
    obj.schemaVersion !== 1 ||
    !obj.entries ||
    typeof obj.entries !== 'object' ||
    Array.isArray(obj.entries)
  ) {
    throw new Error('hard-limits baseline requires schemaVersion=1 and entries map')
  }
  const files = new Set<string>()
  for (const [k, v] of Object.entries(obj.entries)) {
    const pipe = k.lastIndexOf('|')
    if (pipe <= 0 || pipe === k.length - 1)
      throw new Error(`invalid baseline key "${k}" (expected "<file>|<CONST_NAME>")`)
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1)
      throw new Error(`invalid baseline count for "${k}": ${String(v)}`)
    files.add(k.slice(0, pipe))
  }
  return makeBaseline(
    obj.entries,
    files.size,
    typeof obj.generatedFrom === 'string' ? obj.generatedFrom : undefined,
  )
}

const FIX_UNREGISTERED =
  'Register via LimitRegistry (@openclaude/kernel) using registry.resolve("<id>") or annotate with "// limit-registered: <id>"'
const FIX_BASELINE_RAISED =
  'arch/hard-limits-baseline.json is shrink-only; register new limits via LimitRegistry instead of adding baseline entries'

export function evaluateHardLimits(
  findings: readonly HardLimitFinding[],
  baseline: HardLimitsBaseline,
): HardLimitViolation[] {
  const violations: HardLimitViolation[] = []
  const seen = new Map<string, number>()
  for (const f of findings) {
    const key = `${f.file}|${f.name}`
    const count = (seen.get(key) ?? 0) + 1
    seen.set(key, count)
    if (count > (baseline.entries[key] ?? 0)) {
      violations.push({
        kind: 'unregistered-hard-limit',
        ruleId: RULE_ID,
        file: f.file,
        line: f.line,
        name: f.name,
        key,
        detail: `${f.file}:${f.line} [${RULE_ID}] unregistered hardcoded limit "${f.name} = ${f.expression}" not in ${BASELINE_REL_PATH}`,
        fixHint: FIX_UNREGISTERED,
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
    if (headVal <= baseVal) continue
    const pipe = key.lastIndexOf('|')
    violations.push({
      kind: 'baseline-raised',
      ruleId: RULE_ID,
      file: pipe > 0 ? key.slice(0, pipe) : BASELINE_REL_PATH,
      name: pipe > 0 ? key.slice(pipe + 1) : key,
      key,
      detail: `${BASELINE_REL_PATH} raised for "${key}" (${baseVal} -> ${headVal})`,
      fixHint: FIX_BASELINE_RAISED,
    })
  }
  return violations
}

function runGit(root: string, args: readonly string[]) {
  const r = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  })
  return { ok: r.status === 0, stdout: r.stdout ?? '' }
}

export function discoverChangedProductionFiles(root: string, baseRef?: string): string[] {
  const files = new Set<string>()
  const add = (out: string) => {
    for (const line of out.split(/\r?\n/)) {
      const norm = relPosix(line.trim())
      if (norm && isProductionHardLimitSource(norm) && existsSync(path.join(root, norm)))
        files.add(norm)
    }
  }
  if (baseRef) {
    const d3 = runGit(root, ['diff', '--name-only', '--diff-filter=ACMR', `${baseRef}...HEAD`])
    add(
      d3.ok
        ? d3.stdout
        : runGit(root, ['diff', '--name-only', '--diff-filter=ACMR', baseRef]).stdout,
    )
  }
  add(runGit(root, ['diff', '--name-only', '--diff-filter=ACMR', 'HEAD']).stdout)
  add(runGit(root, ['ls-files', '--others', '--exclude-standard']).stdout)
  return [...files].sort()
}

function parseArgs(argv: readonly string[]) {
  const opts = {
    help: false,
    root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    baselineRel: BASELINE_REL_PATH,
    writeBaseline: false,
    reportOnly: false,
    changedOnly: false,
    baseRef: undefined as string | undefined,
    json: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--write-baseline') opts.writeBaseline = true
    else if (a === '--enforce') opts.reportOnly = false
    else if (a === '--report-only') opts.reportOnly = true
    else if (a === '--changed-only') opts.changedOnly = true
    else if (a === '--json') opts.json = true
    else if (a === '--root' && argv[i + 1]) opts.root = path.resolve(argv[++i]!)
    else if (a === '--baseline' && argv[i + 1]) opts.baselineRel = argv[++i]!
    else if (a === '--base' && argv[i + 1]) opts.baseRef = argv[++i]!
    else if (a === '--help' || a === '-h') opts.help = true
    else throw new Error(`Unknown or incomplete argument: ${a}`)
  }
  return opts
}

function failErr(msg: string): number {
  console.error(`[${RULE_ID}] ERROR: ${msg}`)
  return 2
}

function emitResult(json: boolean, payload: Record<string, unknown>, text: string, isErr = false) {
  ;(isErr ? console.error : console.log)(json ? JSON.stringify(payload) : text)
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const t0 = performance.now()
  let opts: ReturnType<typeof parseArgs>
  try {
    opts = parseArgs(argv)
  } catch (err) {
    return failErr(err instanceof Error ? err.message : String(err))
  }
  if (opts.help) {
    console.log(
      'Usage: tsx scripts/check-hard-limits.ts [--enforce] [--write-baseline] [--report-only] [--changed-only] [--base <ref>] [--root <dir>] [--baseline <rel>] [--json]',
    )
    return 0
  }

  const files =
    opts.changedOnly && !opts.writeBaseline
      ? discoverChangedProductionFiles(opts.root, opts.baseRef)
      : discoverProductionFiles(opts.root)
  if (!opts.changedOnly) {
    const covErr = checkGatewayCoverage(opts.root, files)
    if (covErr) return failErr(covErr)
  }

  const findings: HardLimitFinding[] = []
  for (const rel of files) {
    try {
      for (const h of scanFileHardLimits(rel, readFileSync(path.join(opts.root, rel), 'utf8')))
        findings.push(h)
    } catch {
      // Ignore concurrently deleted file
    }
  }

  const baselineAbs = path.join(opts.root, opts.baselineRel)
  const durationMs = Math.round(performance.now() - t0)

  const baseMeta = { ruleId: RULE_ID, scannedFiles: files.length, durationMs }
  if (opts.writeBaseline) {
    const shaRes = runGit(opts.root, ['rev-parse', '--short', 'HEAD'])
    const sha = shaRes.ok && shaRes.stdout.trim().length >= 7 ? shaRes.stdout.trim() : undefined
    const baseline = buildHardLimitsBaseline(findings, sha)
    mkdirSync(path.dirname(baselineAbs), { recursive: true })
    writeFileSync(baselineAbs, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8')
    emitResult(
      opts.json,
      { mode: 'write-baseline', ...baseMeta, ...baseline.summary, baselinePath: opts.baselineRel },
      `[${RULE_ID}] wrote ${opts.baselineRel}: ${baseline.summary.totalEntries} hard limits across ${baseline.summary.totalFiles} files (scanned ${files.length} files in ${durationMs}ms)`,
    )
    return 0
  }

  if (opts.reportOnly) {
    const lines = findings.map((f) => `  ${f.file}:${f.line} ${f.name} = ${f.expression}`)
    emitResult(
      opts.json,
      { mode: 'report-only', ...baseMeta, findingsCount: findings.length, findings },
      [
        `[${RULE_ID}] REPORT: ${findings.length} hard limits across ${files.length} files (${durationMs}ms)`,
        ...lines,
      ].join('\n'),
    )
    return 0
  }

  if (!existsSync(baselineAbs)) {
    return failErr(`missing baseline file ${opts.baselineRel}. Run with --write-baseline first.`)
  }
  let baseline: HardLimitsBaseline
  try {
    baseline = parseHardLimitsBaseline(JSON.parse(readFileSync(baselineAbs, 'utf8')))
  } catch (err) {
    return failErr(
      `invalid baseline ${opts.baselineRel}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const violations = evaluateHardLimits(findings, baseline)
  if (opts.baseRef) {
    const baseRes = runGit(opts.root, ['show', `${opts.baseRef}:${relPosix(opts.baselineRel)}`])
    if (baseRes.ok) {
      try {
        violations.push(
          ...compareHardLimitsBaselines(
            parseHardLimitsBaseline(JSON.parse(baseRes.stdout)),
            baseline,
          ),
        )
      } catch {
        // Ignore pre-schema historical baseline
      }
    }
  }

  const ok = violations.length === 0
  const mode = opts.changedOnly ? 'enforce-changed-only' : 'enforce'
  const text = ok
    ? `[${RULE_ID}] PASS: 0 new unregistered hard limits (checked ${files.length} files, ${findings.length} legacy baseline hits / ${baseline.summary.totalEntries} baseline cap, ${durationMs}ms)`
    : [
        `[${RULE_ID}] FAIL: ${violations.length} unregistered hard-limit violation(s) (scanned ${files.length} files in ${durationMs}ms):`,
        ...violations.map((v) => `  - ${v.detail}\n    fix: ${v.fixHint}`),
      ].join('\n')
  emitResult(
    opts.json,
    {
      mode,
      ...baseMeta,
      ok,
      findingsCount: findings.length,
      baselineEntries: baseline.summary.totalEntries,
      violationsCount: violations.length,
      violations,
    },
    text,
    !ok,
  )
  return ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main())
}
