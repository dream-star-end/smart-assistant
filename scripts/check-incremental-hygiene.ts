#!/usr/bin/env -S npx tsx
/**
 * Fast (<1s) Incremental Anti-Rot Hygiene Gate (W3-2).
 *
 * Strictly incremental — ONLY checks files/lines introduced in the current diff
 * relative to `--base <ref>` (auto-detecting `origin/feat/v5-aurora-rewrite`, fallback `HEAD~1`).
 * Never penalizes untouched legacy files or pre-existing lines.
 *
 * Rules:
 *   1. `INC-UNMAPPED-MODULE`: Every newly added production TS/TSX file under
 *      `packages/<pkg>/src/**` (or `packages/channels/<ch>/src/**`) must match
 *      at least one module in `arch/modules.json` (0 new `R1-unmapped`).
 *      When unmapped, prints the closest suggested module(s) by path prefix.
 *   2. `INC-EMPTY-CATCH`: Every newly added (`+`) line in modified/added production
 *      TS/TSX files must not introduce an uncommented empty `catch {}` block.
 *      Explicitly commented swallows (e.g. `catch { /* ignore *\/ }`,
 *      `catch { /* best-effort *\/ }`, `catch { // intentionally ignored }`) are allowed.
 *
 * Usage:
 *   npx tsx scripts/check-incremental-hygiene.ts [--root <repo>] [--base <ref>]
 *                                                [--head <ref>] [--enforce] [--json]
 *
 * Exit: 0 ok, 1 hygiene violation(s), 2 usage/IO/git error.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { globToRegExp, specificity } from './lib/archMapUpgrades.js'

export const MODULES_PATH = 'arch/modules.json'

export type HygieneRuleId = 'INC-UNMAPPED-MODULE' | 'INC-EMPTY-CATCH'

export interface HygieneViolation {
  rule: HygieneRuleId
  file: string
  line?: number
  detail: string
  suggestion?: string
}

export interface IncrementalHygieneResult {
  baseRef: string
  headRef: string | null
  checkedAddedFiles: number
  checkedDiffFiles: number
  violations: HygieneViolation[]
}

interface ModuleRule {
  id: string
  glob: string
  re: RegExp
  score: number
  prefix: string
}

interface ModulesJson {
  schema: number
  modules: Record<string, { layer: string; match: string[]; scope?: string[] }>
}

const EXCLUDE_RE = [
  /(^|\/)(node_modules|dist|dist-types|build|coverage|generated|__fixtures__|fixtures|__snapshots__|__tests__|__smoke__|test|tests|browser-tests|vendor)\//,
  /\.d\.[cm]?ts$/,
  /\.(test|spec|integ\.test|node-test)\.[cm]?tsx?$/,
]

export function isPackageProductionTsFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!/^packages\/(?:channels\/[^/]+|[^/]+)\/src\/.+\.(?:ts|tsx|mts)$/.test(norm)) {
    return false
  }
  return !EXCLUDE_RE.some((re) => re.test(norm))
}

export function loadModuleRules(root: string): ModuleRule[] {
  const abs = path.join(root, MODULES_PATH)
  if (!existsSync(abs)) {
    throw new Error(`missing ${MODULES_PATH}`)
  }
  const raw = JSON.parse(readFileSync(abs, 'utf8')) as ModulesJson
  if (!raw || raw.schema !== 1 || !raw.modules || typeof raw.modules !== 'object') {
    throw new Error(`invalid ${MODULES_PATH}: expected { schema: 1, modules: {...} }`)
  }
  const rules: ModuleRule[] = []
  for (const [id, def] of Object.entries(raw.modules)) {
    if (!Array.isArray(def.match)) continue
    for (const glob of def.match) {
      const star = glob.indexOf('*')
      const prefix = star >= 0 ? glob.slice(0, star) : glob
      rules.push({
        id,
        glob,
        re: globToRegExp(glob),
        score: specificity(glob),
        prefix,
      })
    }
  }
  return rules
}

export function matchModule(rules: readonly ModuleRule[], file: string): string | null {
  let best: { id: string; score: number } | null = null
  for (const r of rules) {
    if (!r.re.test(file)) continue
    if (!best || r.score > best.score) best = { id: r.id, score: r.score }
  }
  return best?.id ?? null
}

function commonPathPrefixLen(a: string, b: string): number {
  const aParts = a.split('/')
  const bParts = b.split('/')
  let matched = 0
  const limit = Math.min(aParts.length, bParts.length)
  for (let i = 0; i < limit; i++) {
    if (aParts[i] !== bParts[i]) break
    matched += aParts[i]!.length + 1
  }
  return matched
}

export function suggestModulesForFile(rules: readonly ModuleRule[], file: string, max = 3): string[] {
  const bestByMod = new Map<string, number>()
  for (const r of rules) {
    const score = commonPathPrefixLen(file, r.prefix)
    if (score === 0) continue
    const prev = bestByMod.get(r.id) ?? 0
    if (score > prev) bestByMod.set(r.id, score)
  }
  return [...bestByMod.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([id]) => id)
}

/**
 * Parses `git diff -U0` unified diff output and returns a map of
 * repo-relative file path -> Set of 1-based added line numbers in the new file.
 */
export function parseAddedLinesByFile(diffText: string): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>()
  let currentFile: string | null = null
  let nextNewLine = 0

  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice('+++ b/'.length).trim()
      if (!result.has(currentFile)) result.set(currentFile, new Set())
      nextNewLine = 0
      continue
    }
    if (line.startsWith('+++ /dev/null')) {
      currentFile = null
      nextNewLine = 0
      continue
    }
    if (line.startsWith('@@ ')) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line)
      if (m) {
        nextNewLine = Number.parseInt(m[1]!, 10)
      }
      continue
    }
    if (!currentFile || nextNewLine <= 0) continue
    if (line.startsWith('+') && !line.startsWith('+++')) {
      result.get(currentFile)!.add(nextNewLine)
      nextNewLine += 1
    } else if (line.startsWith(' ')) {
      nextNewLine += 1
    }
  }
  return result
}

function hasMeaningfulComment(snippet: string, isTsx: boolean): boolean {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    isTsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard,
    snippet,
  )
  let token = scanner.scan()
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const raw = scanner.getTokenText()
      const cleaned = raw
        .replace(/^\/\/|^\/\*|\*\/$/g, '')
        .replace(/[*_\s/\\-]+/g, '')
      if (cleaned.length >= 2) return true
    }
    token = scanner.scan()
  }
  return false
}

/**
 * AST check for empty `catch {}` blocks overlapping any line in `addedLines`
 * (or all lines when `addedLines === null`, e.g. newly added files).
 * Ignores catch blocks that contain an explicit rationale comment inside `{ ... }`
 * or trailing on the catch closing line.
 */
export function findNewEmptyCatchesInSource(
  filePath: string,
  sourceText: string,
  addedLines: ReadonlySet<number> | null,
): Array<{ line: number; snippet: string }> {
  const isTsx = /\.tsx$/i.test(filePath)
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    isTsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const hits: Array<{ line: number; snippet: string }> = []
  const lines = sourceText.split('\n')

  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      const catchStart = node.getStart(sf)
      const blockStart = node.block.getStart(sf)
      const blockEnd = node.block.getEnd()
      const startLine = sf.getLineAndCharacterOfPosition(catchStart).line + 1
      const endLine = sf.getLineAndCharacterOfPosition(Math.max(catchStart, blockEnd - 1)).line + 1

      let touchesAdded = addedLines === null
      if (!touchesAdded && addedLines) {
        for (let ln = startLine; ln <= endLine; ln++) {
          if (addedLines.has(ln)) {
            touchesAdded = true
            break
          }
        }
      }

      if (touchesAdded) {
        // Slice strictly inside `{ ... }`
        const inner = sourceText.slice(blockStart + 1, Math.max(blockStart + 1, blockEnd - 1))
        // Also check trailing comment on the closing `}` line (e.g. `} // best-effort`)
        const endLineText = lines[endLine - 1] ?? ''
        const endCol = sf.getLineAndCharacterOfPosition(blockEnd).character
        const trailing = endLineText.slice(endCol)
        if (!hasMeaningfulComment(inner, isTsx) && !hasMeaningfulComment(trailing, isTsx)) {
          const snippet = sourceText
            .slice(catchStart, blockEnd)
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 80)
          hits.push({ line: startLine, snippet })
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return hits
}

function runGit(root: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('git', ['-c', 'safe.directory=*', '-C', root, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

function gitRefExists(root: string, ref: string): boolean {
  return runGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).status === 0
}

function resolveGitCommitSha(root: string, ref: string): string | null {
  const r = runGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null
}

function isGitWorktreeClean(root: string): boolean {
  const r = runGit(root, ['--no-optional-locks', 'status', '--porcelain'])
  return r.status === 0 && r.stdout.trim() === ''
}

export function resolveDefaultBaseRef(root: string): string {
  const headSha = resolveGitCommitSha(root, 'HEAD')
  const isClean = isGitWorktreeClean(root)
  for (const candidate of ['origin/feat/v5-aurora-rewrite', 'feat/v5-aurora-rewrite', 'HEAD~1']) {
    const candSha = resolveGitCommitSha(root, candidate)
    if (!candSha) continue
    if (
      isClean &&
      headSha &&
      (candidate === 'origin/feat/v5-aurora-rewrite' || candidate === 'feat/v5-aurora-rewrite')
    ) {
      const mb = runGit(root, ['merge-base', candidate, 'HEAD'])
      if (mb.status === 0 && mb.stdout.trim() === headSha) continue
    }
    return candidate
  }
  return 'HEAD'
}

function resolveMergeBase(root: string, baseRef: string, headRef: string): string {
  const mb = runGit(root, ['merge-base', baseRef, headRef])
  if (mb.status === 0 && mb.stdout.trim()) return mb.stdout.trim()
  return baseRef
}

function readFileAtRef(root: string, ref: string, relPath: string): string | null {
  const r = runGit(root, ['show', `${ref}:${relPath}`])
  return r.status === 0 ? r.stdout : null
}

export function checkIncrementalHygiene(opts: {
  root: string
  baseRef?: string
  headRef?: string | null
}): IncrementalHygieneResult {
  const root = path.resolve(opts.root)
  const baseRef = opts.baseRef ?? resolveDefaultBaseRef(root)
  const headRef = opts.headRef ?? null

  if (!gitRefExists(root, baseRef)) {
    throw new Error(`base git ref not found: ${baseRef}`)
  }
  if (headRef && !gitRefExists(root, headRef)) {
    throw new Error(`head git ref not found: ${headRef}`)
  }

  const compareBase = resolveMergeBase(root, baseRef, headRef ?? 'HEAD')
  const rules = loadModuleRules(root)

  const nameStatusArgs = headRef
    ? ['diff', '--name-status', '--diff-filter=AM', `${compareBase}..${headRef}`, '--', 'packages']
    : ['diff', '--name-status', '--diff-filter=AM', compareBase, '--', 'packages']
  const nsRes = runGit(root, nameStatusArgs)
  if (nsRes.status !== 0) {
    throw new Error(`git diff --name-status failed: ${nsRes.stderr.trim()}`)
  }

  const addedFiles = new Set<string>()
  const modifiedFiles = new Set<string>()
  for (const line of nsRes.stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split('\t')
    const status = parts[0] ?? ''
    const filePath = parts[parts.length - 1] ?? ''
    if (!filePath || !isPackageProductionTsFile(filePath)) continue
    if (status.startsWith('A')) addedFiles.add(filePath)
    else if (status.startsWith('M')) modifiedFiles.add(filePath)
  }

  // Include untracked files when checking the working tree (no explicit --head)
  if (!headRef) {
    const untrackedRes = runGit(root, ['ls-files', '--others', '--exclude-standard', '--', 'packages'])
    if (untrackedRes.status === 0) {
      for (const line of untrackedRes.stdout.split('\n')) {
        const rel = line.trim()
        if (rel && isPackageProductionTsFile(rel)) addedFiles.add(rel)
      }
    }
  }

  const violations: HygieneViolation[] = []

  // Rule 1: Newly added production files must map to arch/modules.json (0 new R1-unmapped)
  for (const file of [...addedFiles].sort()) {
    const mod = matchModule(rules, file)
    if (!mod) {
      const suggestions = suggestModulesForFile(rules, file)
      const hint =
        suggestions.length > 0
          ? `Suggested module(s) in ${MODULES_PATH}: ${suggestions.join(', ')}`
          : `Add a matching glob to ${MODULES_PATH}`
      violations.push({
        rule: 'INC-UNMAPPED-MODULE',
        file,
        detail: `New production file is not mapped to any module in ${MODULES_PATH} (R1-unmapped).`,
        suggestion: hint,
      })
    }
  }

  // Rule 2: Newly added lines in added/modified production files must not add uncommented empty catch {}
  const diffFiles = new Set<string>([...addedFiles, ...modifiedFiles])
  let addedLinesByFile = new Map<string, Set<number>>()
  if (modifiedFiles.size > 0) {
    const diffArgs = headRef
      ? ['diff', '-U0', '--no-color', `${compareBase}..${headRef}`, '--', ...[...modifiedFiles].sort()]
      : ['diff', '-U0', '--no-color', compareBase, '--', ...[...modifiedFiles].sort()]
    const diffRes = runGit(root, diffArgs)
    if (diffRes.status !== 0) {
      throw new Error(`git diff -U0 failed: ${diffRes.stderr.trim()}`)
    }
    addedLinesByFile = parseAddedLinesByFile(diffRes.stdout)
  }

  for (const file of [...diffFiles].sort()) {
    let sourceText: string | null = null
    if (headRef) {
      sourceText = readFileAtRef(root, headRef, file)
    } else {
      const abs = path.join(root, file)
      if (existsSync(abs)) sourceText = readFileSync(abs, 'utf8')
    }
    if (sourceText === null) continue

    const lineFilter = addedFiles.has(file) ? null : (addedLinesByFile.get(file) ?? new Set<number>())
    const emptyCatches = findNewEmptyCatchesInSource(file, sourceText, lineFilter)
    for (const hit of emptyCatches) {
      violations.push({
        rule: 'INC-EMPTY-CATCH',
        file,
        line: hit.line,
        detail: `Newly added uncommented empty catch block: \`${hit.snippet}\``,
        suggestion:
          'Handle/log the error, or add an explicit rationale comment inside the catch block (e.g. `/* ignore: ... */` or `/* best-effort */`).',
      })
    }
  }

  return {
    baseRef,
    headRef,
    checkedAddedFiles: addedFiles.size,
    checkedDiffFiles: diffFiles.size,
    violations,
  }
}

export function main(argv: string[]): number {
  let root = ''
  let baseRef: string | undefined
  let headRef: string | null = null
  let jsonOut = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--root') {
      root = argv[++i] ?? ''
      if (!root) {
        console.error('[incremental-hygiene] --root requires a directory')
        return 2
      }
    } else if (arg.startsWith('--root=')) {
      root = arg.slice('--root='.length)
    } else if (arg === '--base') {
      baseRef = argv[++i] ?? ''
      if (!baseRef) {
        console.error('[incremental-hygiene] --base requires a git ref')
        return 2
      }
    } else if (arg.startsWith('--base=')) {
      baseRef = arg.slice('--base='.length)
    } else if (arg === '--head') {
      headRef = argv[++i] ?? ''
      if (!headRef) {
        console.error('[incremental-hygiene] --head requires a git ref')
        return 2
      }
    } else if (arg.startsWith('--head=')) {
      headRef = arg.slice('--head='.length)
    } else if (arg === '--enforce') {
      // Default mode already exits 1 on violations; accepted for CLI parity.
    } else if (arg === '--json') {
      jsonOut = true
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        'Usage: npx tsx scripts/check-incremental-hygiene.ts [--root <repo>] [--base <ref>] [--head <ref>] [--enforce] [--json]',
      )
      return 0
    } else {
      console.error(`[incremental-hygiene] unknown arg: ${arg}`)
      return 2
    }
  }

  if (!root) {
    try {
      root = execFileSync(
        'git',
        ['-c', 'safe.directory=*', 'rev-parse', '--show-toplevel'],
        { encoding: 'utf8' },
      ).trim()
    } catch {
      root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    }
  }

  const t0 = Date.now()
  let res: IncrementalHygieneResult
  try {
    res = checkIncrementalHygiene({ root, baseRef, headRef })
  } catch (err) {
    console.error(`[incremental-hygiene] FAIL: ${(err as Error).message}`)
    return 2
  }
  const elapsedMs = Date.now() - t0

  if (jsonOut) {
    console.log(JSON.stringify({ ...res, elapsedMs }, null, 2))
  } else {
    for (const v of res.violations) {
      const loc = v.line ? `${v.file}:${v.line}` : v.file
      console.error(
        [
          `[GATE-ERROR] ${v.rule} at ${loc}`,
          `  Violation : ${v.detail}`,
          `  How to Fix: ${v.suggestion ?? 'Resolve the incremental hygiene violation.'}`,
          `  Re-verify : npx tsx scripts/check-incremental-hygiene.ts --base ${res.baseRef}`,
        ].join('\n'),
      )
    }
    console.log(
      `[incremental-hygiene] base=${res.baseRef}${res.headRef ? ` head=${res.headRef}` : ''} addedProdFiles=${res.checkedAddedFiles} diffProdFiles=${res.checkedDiffFiles} violations=${res.violations.length} (${elapsedMs}ms)`,
    )
  }

  return res.violations.length > 0 ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)))
}
