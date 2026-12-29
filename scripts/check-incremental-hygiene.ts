#!/usr/bin/env -S npx tsx
/**
 * Fast (<2s) Incremental Anti-Rot Hygiene Gate (W3-2 + OCV5-1562).
 *
 * Strictly incremental — ONLY checks files/lines introduced in the current diff
 * relative to `--base <ref>` (auto-detecting `origin/feat/v5-aurora-rewrite`, fallback `HEAD~1`).
 * Never penalizes untouched legacy files or pre-existing lines.
 *
 * Production scope: `packages/<pkg>/src/**`, `packages/channels/<ch>/src/**`,
 * `apps/<app>/src/**`, and `apps/<app>/entry/src/**` (`.ts/.tsx/.mts/.mjs`, excluding tests/d.ts/generated).
 *
 * Rules:
 *   1. `INC-UNMAPPED-MODULE`: Every newly added production file must match at least one
 *      module in `arch/modules.json` (0 new `R1-unmapped`).
 *   2. `INC-NEW-FILE-SIZE`: Every newly added (`A`) production file must not exceed 800 lines.
 *   3. `INC-EMPTY-CATCH`: Every newly added (`+`) line in modified/added production files
 *      must not introduce an uncommented empty `catch {}` block.
 *   4. `INC-BILLING-SQL`: Newly added lines outside modules carrying the `billing-sql`
 *      authority must not introduce raw billing-table DML (`R3-billing-sql`).
 *   5. `INC-INTRAMODULE-BOUNDARY`: Modified/added production files must not introduce
 *      subdomain boundary violations (`R2-intramodule-boundary`).
 *   6. `INC-FILE-CYCLE`: Modified/added production files must not introduce file-level
 *      circular value imports (`R2-file-cycle`).
 *
 * Rules 7–9 use the actual merge base, not old repository budgets. No full-tree scan:
 *   compare over-limit dimensions of named functions and unhandled void errors per file;
 *   compare normalized cross-file duplication within the changed production files.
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
import { detectCrossFileClones } from './check-clones-ratchet.js'
import { analyzeSourceComplexity, DEFAULT_LIMITS, exceedsLimits } from './check-complexity-ratchet.js'
import { scanSourceForVoidErr } from './check-void-err-ratchet.js'
import {
  CachedImportResolver,
  MODULES_PATH,
  type ModuleRule,
  NEW_FILE_MAX_LINES,
  type ValueImportEdge,
  countSourceLines,
  extractValueImports,
  findIntramoduleViolationsInFile,
  findNewBillingSqlInSource,
  findNewFileCycles,
  isProductionSourceFile,
  loadArchModel,
  matchModule,
  parseSourceFile,
} from './lib/incrementalHygieneArch.js'

export {
  MODULES_PATH,
  NEW_FILE_MAX_LINES,
  countSourceLines,
  findNewBillingSqlInSource,
  isProductionSourceFile,
  matchModule,
}

export type HygieneRuleId =
  | 'INC-UNMAPPED-MODULE'
  | 'INC-NEW-FILE-SIZE'
  | 'INC-EMPTY-CATCH'
  | 'INC-BILLING-SQL'
  | 'INC-INTRAMODULE-BOUNDARY'
  | 'INC-FILE-CYCLE'
  | 'INC-COMPLEXITY'
  | 'INC-VOID-ERR'
  | 'INC-CLONE'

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

/** Backward-compatible alias for `isProductionSourceFile` (now also covers `apps/<app>/src/**` & `.mjs`). */
export function isPackageProductionTsFile(relPath: string): boolean {
  return isProductionSourceFile(relPath)
}

export function loadModuleRules(root: string): ModuleRule[] {
  return loadArchModel(root).rules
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
  parsedSf?: ts.SourceFile,
): Array<{ line: number; snippet: string }> {
  if (!/\bcatch\b/.test(sourceText)) return []
  const isTsx = /\.tsx$/i.test(filePath)
  const sf = parsedSf ?? parseSourceFile(filePath, sourceText)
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
        const inner = sourceText.slice(blockStart + 1, Math.max(blockStart + 1, blockEnd - 1))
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

// Compare only excess over the normal limits. A legacy 300-line function is not a
// reason to reject e.g. a complexity change from 3 to 4, or a rename of that file.
function findDebtGrowth(
  files: ReadonlySet<string>,
  readBefore: (file: string) => string,
  readAfter: (file: string) => string,
): HygieneViolation[] {
  const violations: HygieneViolation[] = []
  const before = []
  const after = []
  for (const file of files) {
    const base = readBefore(file)
    const text = readAfter(file)
    before.push({ file, text: base })
    after.push({ file, text })
    const over = analyzeSourceComplexity(file, text).filter(m => exceedsLimits(m))
    if (over.length) {
      const old = new Map(analyzeSourceComplexity(file, base).map(m => [m.key, m]))
      for (const m of over) {
        const previous = old.get(m.key)
        const growth = []
        for (const dim of ['lines', 'ccDirect', 'maxNesting'] as const) {
          const allowed = Math.max(DEFAULT_LIMITS[dim], previous?.[dim] ?? 0)
          if (m[dim] > allowed) growth.push(`${dim} ${m[dim]} > ${allowed}`)
        }
        if (growth.length) violations.push({
          rule: 'INC-COMPLEXITY', file, line: m.startLine,
          detail: `${m.fnName}: ${growth.join(', ')}`,
          suggestion: 'Extract a cohesive step or simplify the decision; do not raise a baseline.',
        })
      }
    }

    if (/\bvoid\b/.test(text)) {
      const now = scanSourceForVoidErr(file, text)
      if (!now.count) continue
      const prior = scanSourceForVoidErr(file, base).count
      if (now.count > prior) violations.push({
        rule: 'INC-VOID-ERR', file,
        detail: `Unhandled void errors: ${prior} -> ${now.count}; inspect lines ${now.hits.map(h => h.line).join(', ')}`,
        suggestion: 'Handle unexpected failures or explain the specific best-effort recovery path.',
      })
    }
  }
  if (after.length > 1) {
    const current = detectCrossFileClones(after)
    if (!current.totalInstances) return violations
    const old = detectCrossFileClones(before)
    if (current.totalInstances > old.totalInstances) {
      const grown = [...current.clusters.values()].find(c => c.instances > (old.clusters.get(c.hash)?.instances ?? 0))!
      const [first] = grown.occurrences
      const locations = grown.occurrences.slice(0, 4).map(o => `${o.file}:${o.startLine}`).join(' / ')
      violations.push({
        rule: 'INC-CLONE', file: first!.file, line: first!.startLine,
        detail: `Duplicate windows among changed files: ${old.totalInstances} -> ${current.totalInstances}; ${locations}`,
        suggestion: 'Share the repeated implementation or contract.',
      })
    }
  }
  return violations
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
  const model = loadArchModel(root)
  const rules = model.rules

  const scopeDirs: string[] = []
  if (existsSync(path.join(root, 'packages'))) scopeDirs.push('packages')
  if (existsSync(path.join(root, 'apps'))) scopeDirs.push('apps')
  if (scopeDirs.length === 0) {
    return { baseRef, headRef, checkedAddedFiles: 0, checkedDiffFiles: 0, violations: [] }
  }

  const nameStatusArgs = headRef
    ? ['diff', '--name-status', '--diff-filter=AMR', `${compareBase}..${headRef}`, '--', ...scopeDirs]
    : ['diff', '--name-status', '--diff-filter=AMR', compareBase, '--', ...scopeDirs]
  const nsRes = runGit(root, nameStatusArgs)
  if (nsRes.status !== 0) {
    throw new Error(`git diff --name-status failed: ${nsRes.stderr.trim()}`)
  }

  const addedFiles = new Set<string>()
  const renamedFiles = new Map<string, string>() // newPath -> oldPath
  const modifiedFiles = new Set<string>()
  for (const line of nsRes.stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split('\t')
    const status = parts[0] ?? ''
    const filePath = parts[parts.length - 1] ?? ''
    if (!filePath || !isProductionSourceFile(filePath)) continue
    if (status.startsWith('A')) {
      addedFiles.add(filePath)
    } else if (status.startsWith('R')) {
      const oldPath = parts[1] ?? filePath
      renamedFiles.set(filePath, oldPath)
      modifiedFiles.add(filePath)
    } else if (status.startsWith('M')) {
      modifiedFiles.add(filePath)
    }
  }

  // Include untracked files when checking the working tree (no explicit --head)
  if (!headRef) {
    const untrackedRes = runGit(root, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '--',
      ...scopeDirs,
    ])
    if (untrackedRes.status === 0) {
      for (const line of untrackedRes.stdout.split('\n')) {
        const rel = line.trim()
        if (rel && isProductionSourceFile(rel)) addedFiles.add(rel)
      }
    }
  }

  const violations: HygieneViolation[] = []
  const headTextCache = new Map<string, string | null>()
  const readHeadFile = (relPath: string): string | null => {
    if (headTextCache.has(relPath)) return headTextCache.get(relPath) ?? null
    let text: string | null = null
    if (headRef) {
      text = readFileAtRef(root, headRef, relPath)
    } else {
      const abs = path.join(root, relPath)
      if (existsSync(abs)) text = readFileSync(abs, 'utf8')
    }
    headTextCache.set(relPath, text)
    return text
  }

  const baseTextCache = new Map<string, string | null>()
  const readBaseFile = (relPath: string): string | null => {
    const baseLookup = renamedFiles.get(relPath) ?? relPath
    if (baseTextCache.has(baseLookup)) return baseTextCache.get(baseLookup) ?? null
    const text = readFileAtRef(root, compareBase, baseLookup)
    baseTextCache.set(baseLookup, text)
    return text
  }

  // Rule 1: Newly added (or renamed into new path) production files must map to arch/modules.json
  const filesForMappingCheck = new Set<string>([...addedFiles, ...renamedFiles.keys()])
  for (const file of [...filesForMappingCheck].sort()) {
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

  // Rule 2: Newly added (`A`) production files must not exceed 800 lines
  for (const file of [...addedFiles].sort()) {
    const sourceText = readHeadFile(file)
    if (sourceText === null) continue
    const lineCount = countSourceLines(sourceText)
    if (lineCount > NEW_FILE_MAX_LINES) {
      violations.push({
        rule: 'INC-NEW-FILE-SIZE',
        file,
        detail: `Newly added production file has ${lineCount} lines (limit: ${NEW_FILE_MAX_LINES}).`,
        suggestion: `Split ${file} into smaller cohesive modules (<= ${NEW_FILE_MAX_LINES} lines per new production file).`,
      })
    }
  }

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

  const resolver = new CachedImportResolver(root)
  const precomputedImports = new Map<string, ValueImportEdge[]>()

  // Rules 3, 4, 5: Per-file diff-scoped checks (empty catch, billing SQL, intramodule boundary)
  for (const file of [...diffFiles].sort()) {
    const sourceText = readHeadFile(file)
    if (sourceText === null) continue

    const isAdded = addedFiles.has(file)
    const isRenamed = renamedFiles.has(file)
    const lineFilter = isAdded ? null : (addedLinesByFile.get(file) ?? new Set<number>())

    let cachedSf: ts.SourceFile | undefined
    const getSf = () => {
      if (!cachedSf) cachedSf = parseSourceFile(file, sourceText)
      return cachedSf
    }

    // Rule 3: INC-EMPTY-CATCH
    if (/\bcatch\b/.test(sourceText)) {
      for (const hit of findNewEmptyCatchesInSource(file, sourceText, lineFilter, getSf())) {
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

    // Rule 4: INC-BILLING-SQL (R3-billing-sql)
    const modId = matchModule(rules, file)
    const hasBillingAuthority = Boolean(
      modId && model.modules[modId]?.authorities?.includes('billing-sql'),
    )
    if (
      !hasBillingAuthority &&
      /credit_ledger|usage_records|request_finalize_journal|orders|topup_orders|refund|credits/i.test(
        sourceText,
      )
    ) {
      for (const hit of findNewBillingSqlInSource(file, sourceText, lineFilter, getSf())) {
        violations.push({
          rule: 'INC-BILLING-SQL',
          file,
          line: hit.line,
          detail: `Raw billing/ledger DML outside \`billing-sql\` authority module (${modId ?? 'unmapped'}): \`${hit.snippet}\``,
          suggestion:
            'Delegate writes to credit_ledger, usage_records, orders, or users.credits through billing/payment service APIs instead of raw SQL DML.',
        })
      }
    }

    // Rule 5: INC-INTRAMODULE-BOUNDARY (R2-intramodule-boundary)
    const hasSubdomains = Boolean(modId && model.subdomainRules.has(modId))
    if (/\b(?:import|export|require)\b/.test(sourceText)) {
      let mayTouchImport = isAdded || isRenamed
      if (!mayTouchImport && lineFilter && lineFilter.size > 0) {
        const linesArr = sourceText.split('\n')
        let lastStaticImportLine = 0
        for (let idx = linesArr.length - 1; idx >= 0; idx--) {
          if (/\bfrom\s+['"]|^\s*import\s+['"]/.test(linesArr[idx]!)) {
            lastStaticImportLine = idx + 1
            break
          }
        }
        mayTouchImport = [...lineFilter].some(
          (ln) =>
            ln <= lastStaticImportLine ||
            /\b(?:import|export|from|require)\b/.test(linesArr[ln - 1] ?? ''),
        )
      }
      if (mayTouchImport) {
        const fileImports = extractValueImports(file, sourceText, getSf())
        precomputedImports.set(file, fileImports)
        if (hasSubdomains) {
          const intramoduleLineFilter = isAdded || isRenamed ? null : lineFilter
          const boundaryHits = findIntramoduleViolationsInFile({
            file,
            sourceText,
            model,
            resolver,
            addedLines: intramoduleLineFilter,
            readBaseFile: isAdded ? undefined : () => readBaseFile(file),
            parsedSf: getSf(),
            precomputedImports: fileImports,
          })
          for (const hit of boundaryHits) {
            violations.push({
              rule: 'INC-INTRAMODULE-BOUNDARY',
              file,
              line: hit.line,
              detail: `Intramodule subdomain boundary violation (${hit.edgeLabel}) importing \`${hit.targetFile}\`.`,
              suggestion:
                'Keep lower-rank subdomains free of imports from higher-rank orchestrators; extract shared helpers to a lower-rank subdomain or use `import type`.',
            })
          }
        }
      }
    }
  }

  // Rule 6: INC-FILE-CYCLE (R2-file-cycle)
  const newCycles = findNewFileCycles({
    changedFiles: diffFiles,
    addedFiles,
    renamedFiles: new Set(renamedFiles.keys()),
    addedLinesByFile,
    resolver,
    readHeadFile,
    readBaseFile,
    precomputedImports,
  })
  for (const cyc of newCycles) {
    const primaryFile = cyc.files.find((f) => diffFiles.has(f)) ?? cyc.files[0]!
    violations.push({
      rule: 'INC-FILE-CYCLE',
      file: primaryFile,
      detail: `Introduced file-level circular value import (${cyc.size} files): ${cyc.files.join(' <-> ')}`,
      suggestion:
        'Break the cycle by extracting shared types/helpers into a leaf file, converting type-only imports to `import type`, or inverting dependency via DI.',
    })
  }

  violations.push(...findDebtGrowth(
    diffFiles,
    file => addedFiles.has(file) ? '' : readBaseFile(file) ?? '',
    file => readHeadFile(file) ?? '',
  ))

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
