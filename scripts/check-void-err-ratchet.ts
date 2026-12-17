/**
 * Naked `void err` Silent Error-Swallowing Zero-Net-Increase Ratchet (ODF-14).
 *
 * Uses the TypeScript Compiler AST (zero regex-on-raw-text false positives
 * inside string literals) to scan production `.ts` / `.tsx` files across `packages/`
 * (excluding tests, `.d.ts`, `generated`, `fixtures`, and `agent-sandbox` skill templates).
 *
 * Flags silent error-swallowing `void <err>` handlers that lack BOTH:
 *   1. Structured error handling (`throw` or a logging/telemetry call in the handler), AND
 *   2. An explicit `// best-effort: <reason>` comment.
 *
 * Covered AST patterns:
 *   - `try { ... } catch (err) { void err }`
 *   - `try { ... } catch (err) { void err; return fallback; }` (and break/continue/assignment without logging)
 *   - `promise.catch((err) => void err)` / `promise.catch((err) => { void err })`
 *
 * Monotonic invariant (`arch/void-err-baseline.json`):
 *   - Per-file count may NEVER exceed baseline (new/unlisted file baseline = 0).
 *   - Repository total may NEVER exceed baseline (shrink-only).
 *   - With `--base <ref>`, verifies baseline itself was not raised compared to `<ref>`.
 *
 * Usage:
 *   npx tsx scripts/check-void-err-ratchet.ts [--enforce|--no-enforce] [--write-baseline] [--json]
 *                                             [--root <repo>] [--base <ref>] [--files <a,b>]
 *
 * Exit: 0 ok, 1 violations (in enforce mode, default true), 2 usage/missing-baseline error.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { checkGatewayCoverage, discoverPackagesProdFiles } from './lib/prodFileDiscovery.js'

export const BASELINE_PATH = 'arch/void-err-baseline.json'
export const BEST_EFFORT_COMMENT_RE = /\bbest-effort\s*:\s*\S+/i

export type VoidErrKind = 'catch-void-err' | 'promise-catch-void-err'

export interface VoidErrHit {
  kind: VoidErrKind
  file: string
  line: number
  param: string
  detail: string
}

export interface VoidErrBaseline {
  schemaVersion: 1
  generatedAt: string
  note?: string
  total: number
  files: Record<string, number>
}

export interface VoidErrViolation {
  kind: 'file-increased' | 'new-file-void-err' | 'total-increased' | 'baseline-raised'
  file: string
  actual: number
  allowed: number
  hits?: VoidErrHit[]
}

const EXCLUDE_PATTERNS = [
  /(^|\/)(node_modules|dist|dist-types|build|vendor|generated|__fixtures__|fixtures|__snapshots__|__tests__|__smoke__)\//,
  /\.d\.[cm]?ts$/,
  /\.(test|spec|integ\.test|node-test)\.[cm]?tsx?$/,
  /^claude-code-best\//,
  /^packages\/commercial\/agent-sandbox\//,
  /^packages\/web-react\/browser-tests\//,
  /(^|\/)agent-sandbox\/.*\/skills\//,
]

const VOID_ERR_SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'dist-types',
  'build',
  'generated',
  '__tests__',
  '__smoke__',
])

const LOG_METHOD_NAMES = new Set([
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'fatal',
  'log',
  'logError',
  'logWarn',
  'reportError',
  'captureException',
])

const LOG_RECEIVER_RE = /(?:console|log|logger|telemetry|audit|metrics|sentry|reporter)/i
const DIRECT_LOG_FN_RE =
  /^(?:log|logError|logWarn|logInfo|logDebug|warn|reportError|captureException)$/i

export function isVoidErrProductionFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/')
  if (!/^packages\/(?:channels\/[^/]+|[^/]+)\/src\/.+\.(?:ts|tsx|mts|cts)$/.test(norm)) {
    return false
  }
  return !EXCLUDE_PATTERNS.some((re) => re.test(norm))
}

interface CommentSpan {
  pos: number
  end: number
  text: string
}

function collectComments(sf: ts.SourceFile): CommentSpan[] {
  const comments = new Map<number, CommentSpan>()
  const visit = (node: ts.Node): void => {
    // The parser already resolved regexes, template continuations and JSX.
    // Only scan trivia at real token boundaries, including punctuation (e.g.
    // a comment just before a closing brace). JSDoc is itself trivia.
    if (ts.isJSDoc(node) || ts.isJsxText(node)) return
    if (!ts.isToken(node)) {
      for (const child of node.getChildren(sf)) visit(child)
      return
    }
    const start = node.getFullStart()
    if (start < 0) return
    for (const ranges of [
      ts.getTrailingCommentRanges(sf.text, start),
      ts.getLeadingCommentRanges(sf.text, start),
    ]) {
      for (const { pos, end } of ranges ?? []) {
        // A comment starting at a given offset has a unique end.
        comments.set(pos, { pos, end, text: sf.text.slice(pos, end) })
      }
    }
  }
  visit(sf)
  return [...comments.values()].sort((a, b) => a.pos - b.pos)
}

function hasBestEffortCommentInRange(
  comments: readonly CommentSpan[],
  start: number,
  end: number,
): boolean {
  for (const c of comments) {
    if (c.end < start) continue
    if (c.pos > end) break
    if (BEST_EFFORT_COMMENT_RE.test(c.text)) return true
  }
  return false
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression
  return cur
}

function isBoundaryNode(node: ts.Node, rootNode: ts.Node): boolean {
  if (node === rootNode) return false
  return ts.isFunctionLike(node) || ts.isCatchClause(node) || ts.isClassLike(node)
}

function containsVoidOfParam(rootNode: ts.Node, paramName: string): ts.Node | null {
  let matched: ts.Node | null = null
  const visit = (node: ts.Node): void => {
    if (matched) return
    if (isBoundaryNode(node, rootNode)) return
    if (ts.isVoidExpression(node)) {
      const inner = unwrapParens(node.expression)
      if (ts.isIdentifier(inner) && inner.text === paramName) {
        matched = node
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(rootNode)
  return matched
}

function isLoggingCall(node: ts.CallExpression): boolean {
  const callee = unwrapParens(node.expression)
  if (ts.isIdentifier(callee)) {
    return DIRECT_LOG_FN_RE.test(callee.text)
  }
  if (ts.isPropertyAccessExpression(callee)) {
    const method = callee.name.text
    if (!LOG_METHOD_NAMES.has(method)) return false
    const receiverText = callee.expression.getText()
    return LOG_RECEIVER_RE.test(receiverText)
  }
  return false
}

function containsThrowOrLogging(rootNode: ts.Node): boolean {
  let found = false
  const visit = (node: ts.Node): void => {
    if (found) return
    if (isBoundaryNode(node, rootNode)) return
    if (ts.isThrowStatement(node)) {
      found = true
      return
    }
    if (ts.isCallExpression(node) && isLoggingCall(node)) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(rootNode)
  return found
}

function enclosingStatementFullStart(node: ts.Node): number | null {
  let cur: ts.Node | undefined = node.parent
  while (cur) {
    if (ts.isExpressionStatement(cur) || ts.isVariableStatement(cur) || ts.isReturnStatement(cur)) {
      return cur.getFullStart()
    }
    if (
      ts.isVoidExpression(cur) ||
      ts.isAwaitExpression(cur) ||
      ts.isParenthesizedExpression(cur) ||
      ts.isCallExpression(cur) ||
      ts.isPropertyAccessExpression(cur) ||
      ts.isVariableDeclaration(cur) ||
      ts.isVariableDeclarationList(cur)
    ) {
      cur = cur.parent
      continue
    }
    return null
  }
  return null
}

/**
 * AST analysis of a single TS/TSX file for naked `void err` silent-swallowing.
 * Zero false positives inside string literals or template strings.
 */
export function scanSourceForVoidErr(
  filePath: string,
  sourceText: string,
): {
  count: number
  hits: VoidErrHit[]
} {
  const isTsx = /\.tsx$/i.test(filePath)
  const scriptKind = isTsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind)
  let comments: CommentSpan[] | undefined
  const getComments = () => (comments ??= collectComments(sf))
  const hits: VoidErrHit[] = []

  const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1

  const visit = (node: ts.Node): void => {
    if (
      ts.isCatchClause(node) &&
      node.variableDeclaration &&
      ts.isIdentifier(node.variableDeclaration.name)
    ) {
      const param = node.variableDeclaration.name.text
      const voidNode = containsVoidOfParam(node.block, param)
      if (voidNode) {
        const hasReason = hasBestEffortCommentInRange(getComments(), node.getFullStart(), node.getEnd())
        const hasAction = containsThrowOrLogging(node.block)
        if (!hasReason && !hasAction) {
          hits.push({
            kind: 'catch-void-err',
            file: filePath,
            line: lineOf(voidNode.getStart(sf)),
            param,
            detail: `naked \`void ${param}\` in catch block without structured logging or \`// best-effort: <reason>\``,
          })
        }
      }
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'catch' &&
      node.arguments.length >= 1
    ) {
      const fn = node.arguments[0]!
      if (
        (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) &&
        fn.parameters.length >= 1 &&
        ts.isIdentifier(fn.parameters[0]!.name)
      ) {
        const param = fn.parameters[0]!.name.text
        const voidNode = containsVoidOfParam(fn.body, param)
        if (voidNode) {
          const stmtFullStart = enclosingStatementFullStart(node)
          const rangeStart =
            stmtFullStart !== null ? Math.min(stmtFullStart, fn.getFullStart()) : fn.getFullStart()
          const hasReason = hasBestEffortCommentInRange(getComments(), rangeStart, fn.getEnd())
          const hasAction = ts.isBlock(fn.body) ? containsThrowOrLogging(fn.body) : false
          if (!hasReason && !hasAction) {
            hits.push({
              kind: 'promise-catch-void-err',
              file: filePath,
              line: lineOf(voidNode.getStart(sf)),
              param,
              detail: `naked \`void ${param}\` in .catch() handler without structured logging or \`// best-effort: <reason>\``,
            })
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return { count: hits.length, hits }
}

export function collectProductionFiles(root: string): string[] {
  return discoverPackagesProdFiles({
    root,
    skipDirs: VOID_ERR_SKIP_DIRS,
    includeFile: isVoidErrProductionFile,
    fallbackRootSrc: false,
  })
}

export function checkDiscoveryCoverage(
  root: string,
  discoveredFiles: readonly string[],
): string | null {
  return checkGatewayCoverage(root, discoveredFiles)
}

export function sumCounts(filesMap: Record<string, number>): number {
  let total = 0
  for (const count of Object.values(filesMap)) total += count
  return total
}

export function scanRepository(
  root: string,
  explicitFiles?: readonly string[],
): {
  scannedFiles: number
  files: Record<string, number>
  total: number
  hitsByFile: Map<string, VoidErrHit[]>
} {
  const relFiles = explicitFiles
    ? [...new Set(explicitFiles.map((f) => f.replace(/\\/g, '/')))]
        .filter((f) => isVoidErrProductionFile(f) && existsSync(path.join(root, f)))
        .sort()
    : collectProductionFiles(root)

  const files: Record<string, number> = {}
  const hitsByFile = new Map<string, VoidErrHit[]>()
  for (const rel of relFiles) {
    const text = readFileSync(path.join(root, rel), 'utf8')
    const { count, hits } = scanSourceForVoidErr(rel, text)
    if (count > 0) {
      files[rel] = count
      hitsByFile.set(rel, hits)
    }
  }
  return {
    scannedFiles: relFiles.length,
    files,
    total: sumCounts(files),
    hitsByFile,
  }
}

export function parseBaseline(raw: unknown): VoidErrBaseline {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${BASELINE_PATH} must be a JSON object`)
  }
  const obj = raw as Partial<VoidErrBaseline>
  if (
    obj.schemaVersion !== 1 ||
    !obj.files ||
    typeof obj.files !== 'object' ||
    Array.isArray(obj.files) ||
    typeof obj.total !== 'number' ||
    !Number.isInteger(obj.total) ||
    obj.total < 0
  ) {
    throw new Error(
      `${BASELINE_PATH} must have schemaVersion=1, non-negative integer total, and files`,
    )
  }
  for (const [file, count] of Object.entries(obj.files)) {
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      throw new Error(`${BASELINE_PATH}: ${file} count must be a non-negative integer`)
    }
  }
  return obj as VoidErrBaseline
}

export function compareAgainstBaseline(
  actualFiles: Record<string, number>,
  baseline: VoidErrBaseline,
  hitsByFile?: Map<string, VoidErrHit[]>,
  opts?: { checkTotal?: boolean },
): VoidErrViolation[] {
  const violations: VoidErrViolation[] = []
  const actualTotal = sumCounts(actualFiles)

  for (const [file, actual] of Object.entries(actualFiles)) {
    const base = baseline.files[file]
    const allowed = base ?? 0
    if (actual > allowed) {
      violations.push({
        kind: base !== undefined ? 'file-increased' : 'new-file-void-err',
        file,
        actual,
        allowed,
        hits: hitsByFile?.get(file),
      })
    }
  }

  if (opts?.checkTotal !== false && actualTotal > baseline.total) {
    violations.push({
      kind: 'total-increased',
      file: BASELINE_PATH,
      actual: actualTotal,
      allowed: baseline.total,
    })
  }

  return violations
}

export function compareBaselineMonotonic(
  base: VoidErrBaseline,
  head: VoidErrBaseline,
): VoidErrViolation[] {
  const violations: VoidErrViolation[] = []
  for (const [file, headCount] of Object.entries(head.files)) {
    const allowed = base.files[file] ?? 0
    if (headCount > allowed) {
      violations.push({
        kind: 'baseline-raised',
        file,
        actual: headCount,
        allowed,
      })
    }
  }
  if (head.total > base.total) {
    violations.push({
      kind: 'baseline-raised',
      file: BASELINE_PATH,
      actual: head.total,
      allowed: base.total,
    })
  }
  return violations
}

function readGitFileAt(root: string, ref: string, rel: string): string | null {
  const r = spawnSync('git', ['-C', root, 'show', `${ref}:${rel}`], {
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  })
  if (r.status !== 0) return null
  return r.stdout
}

function main(argv: string[]): number {
  let root = ''
  let enforce = true
  let writeBaseline = false
  let asJson = false
  let base = ''
  let explicitFiles: string[] | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--root') root = argv[++i] ?? ''
    else if (arg === '--enforce') enforce = true
    else if (arg === '--no-enforce' || arg === '--warn-only') enforce = false
    else if (arg === '--write-baseline') writeBaseline = true
    else if (arg === '--json') asJson = true
    else if (arg === '--base') base = argv[++i] ?? ''
    else if (arg === '--files') {
      const raw = argv[++i] ?? ''
      explicitFiles = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    } else {
      console.error(`unknown arg: ${arg}`)
      return 2
    }
  }

  let repoRoot: string
  try {
    repoRoot = root
      ? path.resolve(root)
      : execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  } catch (err) {
    console.error(`[check-void-err-ratchet] git root error: ${(err as Error).message}`)
    return 2
  }

  if (enforce && !explicitFiles && !writeBaseline) {
    const discovered = collectProductionFiles(repoRoot)
    const coverageErr = checkDiscoveryCoverage(repoRoot, discovered)
    if (coverageErr) {
      console.error(`[GATE-ERROR] VOID-ERR-RATCHET (coverage-zero): ${coverageErr}`)
      return 1
    }
  }

  const scan = scanRepository(repoRoot, explicitFiles)
  const baselineAbs = path.join(repoRoot, BASELINE_PATH)

  if (writeBaseline) {
    if (explicitFiles) {
      console.error('--write-baseline cannot be combined with --files')
      return 2
    }
    const nextBaseline: VoidErrBaseline = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString().slice(0, 10),
      note: 'Zero-net-increase shrink-only ratchet for naked `void err` silent-swallowing catch blocks lacking structured logging or `// best-effort: <reason>` (ODF-14).',
      total: scan.total,
      files: scan.files,
    }
    mkdirSync(path.dirname(baselineAbs), { recursive: true })
    writeFileSync(baselineAbs, `${JSON.stringify(nextBaseline, null, 2)}\n`)
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            wrote: BASELINE_PATH,
            scannedFiles: scan.scannedFiles,
            total: scan.total,
            filesWithVoidErr: Object.keys(scan.files).length,
          },
          null,
          2,
        ),
      )
    } else {
      console.log(
        `void-err baseline written to ${BASELINE_PATH}: ${scan.scannedFiles} files scanned, ${Object.keys(scan.files).length} files with naked void err, total=${scan.total}`,
      )
    }
    return 0
  }

  if (!existsSync(baselineAbs)) {
    console.error(`[check-void-err-ratchet] missing baseline: ${BASELINE_PATH}`)
    return 2
  }

  let headBaseline: VoidErrBaseline
  try {
    headBaseline = parseBaseline(JSON.parse(readFileSync(baselineAbs, 'utf8')))
  } catch (err) {
    console.error(`[check-void-err-ratchet] invalid baseline: ${(err as Error).message}`)
    return 2
  }

  const violations: VoidErrViolation[] = compareAgainstBaseline(
    scan.files,
    headBaseline,
    scan.hitsByFile,
    { checkTotal: !explicitFiles },
  )

  if (base) {
    const baseText = readGitFileAt(repoRoot, base, BASELINE_PATH)
    if (baseText !== null) {
      try {
        const baseBaseline = parseBaseline(JSON.parse(baseText))
        violations.push(...compareBaselineMonotonic(baseBaseline, headBaseline))
      } catch (err) {
        console.error(
          `[check-void-err-ratchet] invalid base baseline at ${base}: ${(err as Error).message}`,
        )
        return 2
      }
    }
  }

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok: violations.length === 0,
          enforce,
          scannedFiles: scan.scannedFiles,
          total: scan.total,
          baselineTotal: headBaseline.total,
          violations,
        },
        null,
        2,
      ),
    )
    return enforce && violations.length > 0 ? 1 : 0
  }

  for (const v of violations) {
    const locs = (v.hits ?? [])
      .slice(0, 5)
      .map((h) => `${h.file}:${h.line} (${h.detail})`)
      .join('; ')
    console.log(
      `::error file=${v.file}::Naked void err increased: ${v.actual} > ${v.allowed} (${v.kind})`,
    )
    console.error(
      [
        `[GATE-ERROR] VOID-ERR-RATCHET (${v.kind}) at ${v.file}`,
        `  Violation : naked \`void err\` count is ${v.actual}; baseline cap is ${v.allowed}`,
        ...(locs ? [`  Locations : ${locs}`] : []),
        '  How to Fix: Replace naked `void err` with structured error logging (e.g. `log.warn({ err }, ...)` / `console.warn(...)`) or re-throw; if silently ignoring a benign error is genuinely intended, document why with an explicit `// best-effort: <reason>` comment.',
        '  Re-verify : npx tsx scripts/check-void-err-ratchet.ts',
      ].join('\n'),
    )
  }

  console.log(
    `void-err ratchet: ${scan.scannedFiles} production TS/TSX files scanned, total=${scan.total} (baseline=${headBaseline.total}), ${violations.length} violations`,
  )
  return enforce && violations.length > 0 ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2))
}
