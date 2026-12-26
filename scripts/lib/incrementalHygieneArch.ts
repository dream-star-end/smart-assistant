/**
 * Fast (<2s) diff-scoped architecture redline helpers for `scripts/check-incremental-hygiene.ts`.
 *
 * Reuses single-source-of-truth rules from `scripts/lib/archMapUpgrades.ts`:
 *   - `BILLING_SQL_RE` (R3-billing-sql)
 *   - `validateAndCompileSubdomains` / `matchSubdomain` / `checkIntramoduleEdge` (R2-intramodule-boundary)
 *   - `findFileCycles` (R2-file-cycle, Tarjan SCC)
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import {
  BILLING_SQL_RE,
  type CompiledSubdomainRule,
  type FileCycle,
  type SubdomainDef,
  checkIntramoduleEdge,
  findFileCycles,
  globToRegExp,
  matchSubdomain,
  specificity,
  validateAndCompileSubdomains,
} from './archMapUpgrades.js'

export const MODULES_PATH = 'arch/modules.json'
export const NEW_FILE_MAX_LINES = 800

export interface ModuleRule {
  id: string
  glob: string
  re: RegExp
  score: number
  prefix: string
}

export interface ModuleMeta {
  layer: string
  match: string[]
  scope?: string[]
  authorities?: string[]
  subdomains?: Record<string, SubdomainDef>
}

export interface ArchModel {
  rules: ModuleRule[]
  modules: Record<string, ModuleMeta>
  subdomainRules: Map<string, CompiledSubdomainRule[]>
}

interface ModulesJson {
  schema: number
  modules: Record<string, ModuleMeta>
}

interface WorkspacePkg {
  name: string
  dir: string
  exports?: unknown
  deps: Set<string>
}

export interface ValueImportEdge {
  spec: string
  startLine: number
  endLine: number
}

const EXCLUDE_RE = [
  /(^|\/)(node_modules|dist|dist-types|build|coverage|generated|__fixtures__|fixtures|__snapshots__|__tests__|__smoke__|test|tests|browser-tests|vendor)\//,
  /\.d\.[cm]?ts$/,
  /\.(test|spec|integ\.test|node-test)\.[cm]?[jt]sx?$/,
]

const RESOLVE_EXTS = ['.ts', '.tsx', '.mts', '.mjs', '.js', '.cjs', '.cts', '.jsx', '.json']
const BILLING_SQL_PREFILTER_RE =
  /credit_ledger|usage_records|request_finalize_journal|orders|topup_orders|refund|credits/i
const DYNAMIC_IMPORT_PREFILTER_RE = /\b(?:import|require)\s*\(/
const FAST_IMPORT_SPEC_RE =
  /\bfrom\s+['"]([^'"]+)['"]|(?:^|[\r\n;])\s*import\s+['"]([^'"]+)['"]|\b(?:import|require)\s*\(\s*['"`]([^'"`${}]+)['"`]\s*\)/g

/**
 * Linear-time O(N) coarse import-specifier extractor for Phase 1 BFS reachability (<0.05ms/file).
 * Guarantees a superset of all real value imports (never false-negative); any candidate
 * SCC discovered in Phase 1 is verified with exact TypeScript AST in Phase 2.
 */
function extractCandidateImportSpecsFast(sourceText: string): string[] {
  const specs: string[] = []
  FAST_IMPORT_SPEC_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = FAST_IMPORT_SPEC_RE.exec(sourceText)) !== null) {
    const spec = m[1] ?? m[2] ?? m[3]
    if (!spec || (!spec.startsWith('.') && !spec.startsWith('@'))) continue
    // Cheaply skip obvious `import type ... from` / `export type ... from` to keep candidate SCCs tiny.
    if (m[1] !== undefined) {
      const lookbackStart = Math.max(0, m.index - 400)
      const before = sourceText.slice(lookbackStart, m.index)
      const stmtIdx = Math.max(before.lastIndexOf('\nimport '), before.lastIndexOf('\nexport '))
      const head = stmtIdx >= 0 ? before.slice(stmtIdx + 1) : before.trimStart()
      if (/^(?:import|export)\s+type\b/.test(head)) continue
    }
    specs.push(spec)
  }
  return specs
}

export function isProductionSourceFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(norm)) return false
  const inPackages = /^packages\/(?:channels\/[^/]+|[^/]+)\/src\/.+/.test(norm)
  const inApps = /^apps\/[^/]+\/(?:entry\/)?src\/.+/.test(norm)
  if (!inPackages && !inApps) return false
  return !EXCLUDE_RE.some((re) => re.test(norm))
}

export function countSourceLines(text: string): number {
  if (text.length === 0) return 0
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

export function loadArchModel(root: string): ArchModel {
  const abs = path.join(root, MODULES_PATH)
  if (!existsSync(abs)) {
    throw new Error(`missing ${MODULES_PATH}`)
  }
  const raw = JSON.parse(readFileSync(abs, 'utf8')) as ModulesJson
  if (!raw || raw.schema !== 1 || !raw.modules || typeof raw.modules !== 'object') {
    throw new Error(`invalid ${MODULES_PATH}: expected { schema: 1, modules: {...} }`)
  }
  const rules: ModuleRule[] = []
  const subdomainRules = new Map<string, CompiledSubdomainRule[]>()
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
    if (def.subdomains !== undefined) {
      subdomainRules.set(id, validateAndCompileSubdomains(id, def.subdomains))
    }
  }
  return { rules, modules: raw.modules, subdomainRules }
}

export function matchModule(rules: readonly ModuleRule[], file: string): string | null {
  let best: { id: string; score: number } | null = null
  for (const r of rules) {
    if (!r.re.test(file)) continue
    if (!best || r.score > best.score) best = { id: r.id, score: r.score }
  }
  return best?.id ?? null
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX
  if (/\.jsx$/i.test(filePath)) return ts.ScriptKind.JSX
  if (/\.[cm]?js$/i.test(filePath)) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function overlapsAddedLines(
  startLine: number,
  endLine: number,
  addedLines: ReadonlySet<number> | null,
): boolean {
  if (addedLines === null) return true
  for (let ln = startLine; ln <= endLine; ln++) {
    if (addedLines.has(ln)) return true
  }
  return false
}

export function parseSourceFile(filePath: string, sourceText: string): ts.SourceFile {
  return ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    scriptKindFor(filePath),
  )
}

/**
 * AST check for `R3-billing-sql` literals/templates overlapping `addedLines`
 * (or all lines when `addedLines === null`, e.g. newly added files).
 */
export function findNewBillingSqlInSource(
  filePath: string,
  sourceText: string,
  addedLines: ReadonlySet<number> | null,
  parsedSf?: ts.SourceFile,
): Array<{ line: number; snippet: string }> {
  if (!BILLING_SQL_PREFILTER_RE.test(sourceText)) return []
  const sf = parsedSf ?? parseSourceFile(filePath, sourceText)
  const hits: Array<{ line: number; snippet: string }> = []

  const checkText = (node: ts.Node, text: string): void => {
    if (!BILLING_SQL_RE.test(text)) return
    const startPos = node.getStart(sf)
    const endPos = Math.max(startPos, node.getEnd() - 1)
    const startLine = sf.getLineAndCharacterOfPosition(startPos).line + 1
    const endLine = sf.getLineAndCharacterOfPosition(endPos).line + 1
    if (!overlapsAddedLines(startLine, endLine, addedLines)) return
    const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 100)
    hits.push({ line: startLine, snippet })
  }

  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      checkText(node, node.text)
    } else if (ts.isTemplateExpression(node)) {
      const combined =
        node.head.text + node.templateSpans.map((s) => ` $ ${s.literal.text}`).join('')
      checkText(node, combined)
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return hits
}

/**
 * Fast value-import extractor (matching `check-architecture.ts` semantics):
 * ignores `import type`, all-type named imports, and `export type ... from`;
 * includes static imports, re-exports, `import = require(...)`, and literal
 * `import('...')` / `require('...')` calls.
 */
export function extractValueImports(
  filePath: string,
  sourceText: string,
  parsedSf?: ts.SourceFile,
): ValueImportEdge[] {
  const sf =
    parsedSf ??
    ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, false, scriptKindFor(filePath))
  const out: ValueImportEdge[] = []
  const push = (node: ts.Node, spec: string): void => {
    const startPos = node.getStart(sf)
    const endPos = Math.max(startPos, node.getEnd() - 1)
    out.push({
      spec,
      startLine: sf.getLineAndCharacterOfPosition(startPos).line + 1,
      endLine: sf.getLineAndCharacterOfPosition(endPos).line + 1,
    })
  }

  const inspectImportLike = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const c = n.importClause
      const allTypeNamed =
        !!c &&
        !c.name &&
        !!c.namedBindings &&
        ts.isNamedImports(c.namedBindings) &&
        c.namedBindings.elements.length > 0 &&
        c.namedBindings.elements.every((e) => e.isTypeOnly)
      const isTypeOnly = !!c && (c.isTypeOnly || allTypeNamed)
      if (!isTypeOnly) push(n, n.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(n) &&
      n.moduleSpecifier &&
      ts.isStringLiteral(n.moduleSpecifier)
    ) {
      if (!n.isTypeOnly) push(n, n.moduleSpecifier.text)
    } else if (
      ts.isImportEqualsDeclaration(n) &&
      ts.isExternalModuleReference(n.moduleReference) &&
      ts.isStringLiteral(n.moduleReference.expression)
    ) {
      if (!n.isTypeOnly) push(n, n.moduleReference.expression.text)
    }
  }

  if (!DYNAMIC_IMPORT_PREFILTER_RE.test(sourceText)) {
    for (const stmt of sf.statements) inspectImportLike(stmt)
    return out
  }

  const visit = (n: ts.Node): void => {
    inspectImportLike(n)
    if (ts.isCallExpression(n)) {
      const callee = n.expression
      const isDynImport = callee.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require'
      if (isDynImport || isRequire) {
        const arg = n.arguments[0]
        if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
          push(n, arg.text)
        }
      }
    }
    ts.forEachChild(n, visit)
  }

  visit(sf)
  return out
}

function exportTargets(exp: unknown, sub: string): string[] {
  if (!exp) return []
  if (typeof exp === 'string') return sub === '.' ? [exp] : []
  if (typeof exp !== 'object') return []
  const map = exp as Record<string, unknown>
  const pick = (v: unknown): string[] => {
    if (typeof v === 'string') return [v]
    if (Array.isArray(v)) return v.flatMap(pick)
    if (v && typeof v === 'object') {
      return Object.entries(v as Record<string, unknown>)
        .filter(([k]) => k !== 'types')
        .flatMap(([, x]) => pick(x))
    }
    return []
  }
  const uniq = (xs: string[]) => [...new Set(xs)]
  if (!Object.keys(map).some((k) => k.startsWith('.'))) return sub === '.' ? uniq(pick(map)) : []
  if (sub in map) return uniq(pick(map[sub]))
  for (const [k, v] of Object.entries(map)) {
    const star = k.indexOf('*')
    if (star < 0) continue
    const pre = k.slice(0, star)
    const post = k.slice(star + 1)
    if (sub.startsWith(pre) && sub.endsWith(post)) {
      return uniq(
        pick(v).map((t) => t.replace('*', sub.slice(pre.length, sub.length - post.length))),
      )
    }
  }
  return []
}

export class CachedImportResolver {
  private readonly pkgs: WorkspacePkg[] = []
  private readonly pkgByName = new Map<string, WorkspacePkg>()
  private readonly dirFilesCache = new Map<string, Set<string> | null>()
  private readonly resolveCache = new Map<string, string[]>()

  constructor(private readonly root: string) {
    const addPkg = (dir: string) => {
      const f = path.join(root, dir, 'package.json')
      if (!existsSync(f)) return
      try {
        const j = JSON.parse(readFileSync(f, 'utf8')) as {
          name?: string
          exports?: unknown
          dependencies?: Record<string, string>
          peerDependencies?: Record<string, string>
          optionalDependencies?: Record<string, string>
        }
        if (typeof j.name === 'string' && j.name) {
          const deps = new Set<string>([
            ...Object.keys(j.dependencies ?? {}),
            ...Object.keys(j.peerDependencies ?? {}),
            ...Object.keys(j.optionalDependencies ?? {}),
          ])
          const pkg: WorkspacePkg = { name: j.name, dir, exports: j.exports, deps }
          this.pkgs.push(pkg)
          this.pkgByName.set(j.name, pkg)
        }
      } catch {
        /* ignore malformed package.json */
      }
    }
    const pkgsDir = path.join(root, 'packages')
    if (existsSync(pkgsDir)) {
      for (const p of readdirSync(pkgsDir)) {
        if (p === 'channels') {
          const chDir = path.join(pkgsDir, 'channels')
          if (existsSync(chDir)) {
            for (const c of readdirSync(chDir)) addPkg(`packages/channels/${c}`)
          }
        } else {
          addPkg(`packages/${p}`)
        }
      }
    }
    const appsDir = path.join(root, 'apps')
    if (existsSync(appsDir)) {
      for (const a of readdirSync(appsDir)) addPkg(`apps/${a}`)
    }
  }

  pkgDirOf(relPath: string): string | null {
    let best: WorkspacePkg | null = null
    for (const p of this.pkgs) {
      if (relPath.startsWith(`${p.dir}/`) && (!best || p.dir.length > best.dir.length)) best = p
    }
    return best?.dir ?? null
  }

  /** Returns workspace package dirs that can transitively depend back on any dir in `seedDirs`. */
  packageDirsReaching(seedDirs: ReadonlySet<string>): Set<string> {
    const allowed = new Set<string>(seedDirs)
    const dirToPkg = new Map(this.pkgs.map((p) => [p.dir, p]))
    const nameToDir = new Map(this.pkgs.map((p) => [p.name, p.dir]))
    // Build reverse dependency graph: targetPkgDir -> [importerPkgDir]
    const reverse = new Map<string, string[]>()
    for (const p of this.pkgs) {
      for (const depName of p.deps) {
        const depDir = nameToDir.get(depName)
        if (!depDir || !dirToPkg.has(depDir)) continue
        const list = reverse.get(depDir) ?? []
        list.push(p.dir)
        reverse.set(depDir, list)
      }
    }
    // Wait: if seed is commercial and commercial depends on gateway, can gateway reach commercial?
    // Only if commercial is in reverse*(gateway) — i.e., gateway (transitively) depends on commercial!
    // Forward-from-target reachability to seedDirs == reverse-from-seedDirs along *forward* deps? No:
    // A node X can reach seed S along forward edges iff S is reachable from X along forward edges,
    // which is equivalent to X being reachable from S along *reverse* edges!
    const queue = [...seedDirs]
    let i = 0
    while (i < queue.length) {
      const cur = queue[i++]!
      for (const importer of reverse.get(cur) ?? []) {
        if (!allowed.has(importer)) {
          allowed.add(importer)
          queue.push(importer)
        }
      }
    }
    return allowed
  }

  private listDirFiles(relDir: string): Set<string> | null {
    const cached = this.dirFilesCache.get(relDir)
    if (cached !== undefined) return cached
    const abs = path.join(this.root, relDir)
    if (!existsSync(abs)) {
      this.dirFilesCache.set(relDir, null)
      return null
    }
    try {
      const files = new Set<string>()
      for (const ent of readdirSync(abs, { withFileTypes: true })) {
        if (ent.isFile()) files.add(ent.name)
      }
      this.dirFilesCache.set(relDir, files)
      return files
    } catch {
      this.dirFilesCache.set(relDir, null)
      return null
    }
  }

  private isFile(rel: string): boolean {
    const slash = rel.lastIndexOf('/')
    const dir = slash >= 0 ? rel.slice(0, slash) : '.'
    const name = slash >= 0 ? rel.slice(slash + 1) : rel
    const files = this.listDirFiles(dir)
    return files?.has(name) ?? false
  }

  private resolveFile(base: string): string | null {
    const noJs = base.replace(/\.(m|c)?js$/, '')
    if (noJs !== base) {
      if (base.endsWith('.cjs') && this.isFile(base)) return base
      // Fast path: ESM TS imports use `.js` specifiers backed by `.ts`/`.tsx` source files.
      if (this.isFile(`${noJs}.ts`)) return `${noJs}.ts`
      if (this.isFile(`${noJs}.tsx`)) return `${noJs}.tsx`
      if (this.isFile(base)) return base
      for (const e of RESOLVE_EXTS) {
        if (this.isFile(noJs + e)) return noJs + e
      }
    } else if (this.isFile(base)) {
      return base
    }
    for (const e of RESOLVE_EXTS) {
      if (this.isFile(base + e)) return base + e
    }
    for (const e of RESOLVE_EXTS) {
      if (this.isFile(`${base}/index${e}`)) return `${base}/index${e}`
    }
    return null
  }

  resolve(from: string, spec: string): string[] {
    if (spec.startsWith('.')) {
      const fromDir = path.posix.dirname(from)
      const cacheKey = `${fromDir}\0${spec}`
      const cached = this.resolveCache.get(cacheKey)
      if (cached) return cached
      const target = this.resolveFile(path.posix.normalize(path.posix.join(fromDir, spec)))
      const res = target ? [target] : []
      this.resolveCache.set(cacheKey, res)
      return res
    }
    const cacheKey = `\0${spec}`
    const cached = this.resolveCache.get(cacheKey)
    if (cached) return cached
    let pkg = this.pkgByName.get(spec)
    if (!pkg) {
      pkg = this.pkgs.find((x) => spec.startsWith(`${x.name}/`))
    }
    if (!pkg) {
      this.resolveCache.set(cacheKey, [])
      return []
    }
    const sub = spec.slice(pkg.name.length + 1)
    const viaExports = exportTargets(pkg.exports, sub ? `./${sub}` : '.')
      .map((t) => this.resolveFile(path.posix.normalize(`${pkg.dir}/${t}`)))
      .filter((f): f is string => !!f)
    if (viaExports.length) {
      const res = [...new Set(viaExports)]
      this.resolveCache.set(cacheKey, res)
      return res
    }
    const f = sub
      ? (this.resolveFile(`${pkg.dir}/src/${sub}`) ?? this.resolveFile(`${pkg.dir}/${sub}`))
      : this.resolveFile(`${pkg.dir}/src/index`)
    const res = f ? [f] : []
    this.resolveCache.set(cacheKey, res)
    return res
  }
}

export interface IntramoduleHit {
  line: number
  targetFile: string
  edgeLabel: string
}

export function findIntramoduleViolationsInFile(opts: {
  file: string
  sourceText: string
  model: ArchModel
  resolver: CachedImportResolver
  addedLines: ReadonlySet<number> | null
  readBaseFile?: () => string | null
  parsedSf?: ts.SourceFile
  precomputedImports?: readonly ValueImportEdge[]
}): IntramoduleHit[] {
  const { file, sourceText, model, resolver, addedLines, readBaseFile, parsedSf, precomputedImports } = opts
  const modId = matchModule(model.rules, file)
  if (!modId) return []
  const subRules = model.subdomainRules.get(modId)
  const modDef = model.modules[modId]
  if (!subRules || !modDef?.subdomains) return []
  const fromSub = matchSubdomain(subRules, file)
  if (!fromSub) return []

  const imports = precomputedImports ?? extractValueImports(file, sourceText, parsedSf)
  const candidateHits: IntramoduleHit[] = []
  for (const imp of imports) {
    if (!overlapsAddedLines(imp.startLine, imp.endLine, addedLines)) continue
    for (const target of resolver.resolve(file, imp.spec)) {
      if (target === file || !isProductionSourceFile(target)) continue
      if (matchModule(model.rules, target) !== modId) continue
      const toSub = matchSubdomain(subRules, target)
      if (!toSub || toSub === fromSub) continue
      const bad = checkIntramoduleEdge(modId, modDef.subdomains, fromSub, toSub)
      if (bad) {
        candidateHits.push({ line: imp.startLine, targetFile: target, edgeLabel: bad })
      }
    }
  }
  if (candidateHits.length === 0 || addedLines === null || !readBaseFile) {
    return candidateHits
  }

  // Lazy diff check for modified files: suppress pre-existing violating edges unchanged from base.
  const baseText = readBaseFile()
  if (baseText === null) return candidateHits
  const baseViolatingKeys = new Set<string>()
  for (const imp of extractValueImports(file, baseText)) {
    for (const target of resolver.resolve(file, imp.spec)) {
      if (target === file) continue
      if (matchModule(model.rules, target) !== modId) continue
      const toSub = matchSubdomain(subRules, target)
      if (!toSub || toSub === fromSub) continue
      const bad = checkIntramoduleEdge(modId, modDef.subdomains, fromSub, toSub)
      if (bad) baseViolatingKeys.add(`${target}|${bad}`)
    }
  }
  return candidateHits.filter((h) => !baseViolatingKeys.has(`${h.targetFile}|${h.edgeLabel}`))
}

/**
 * Two-phase Tarjan SCC file-cycle detector scoped strictly to files reachable
 * from `changedFiles` (<200ms even across large monorepo subgraphs):
 *   - Phase 1: fast lexical import-specifier BFS (superset of value imports, ~0.02ms/file)
 *     + Tarjan SCC to find candidate cycles touching `changedFiles`.
 *   - Phase 2: exact TypeScript AST value-import verification on candidate SCC members
 *     + lazy base-ref verification so untouched pre-existing cycles are never blamed.
 */
export function findNewFileCycles(opts: {
  changedFiles: ReadonlySet<string>
  addedFiles?: ReadonlySet<string>
  renamedFiles?: ReadonlySet<string>
  addedLinesByFile?: ReadonlyMap<string, ReadonlySet<number>>
  resolver: CachedImportResolver
  readHeadFile: (relPath: string) => string | null
  readBaseFile: (relPath: string) => string | null
  precomputedImports?: ReadonlyMap<string, readonly ValueImportEdge[]>
}): FileCycle[] {
  const {
    changedFiles,
    addedFiles,
    renamedFiles,
    addedLinesByFile,
    resolver,
    readHeadFile,
    readBaseFile,
    precomputedImports,
  } = opts
  if (changedFiles.size === 0) return []

  // Only traverse into workspace packages that can transitively reach a changed file's package
  // (plus always traverse relative `./`/`../` imports within/across dirs).
  const changedPkgDirs = new Set<string>()
  for (const f of changedFiles) {
    const d = resolver.pkgDirOf(f)
    if (d) changedPkgDirs.add(d)
  }
  const reachablePkgDirs = resolver.packageDirsReaching(changedPkgDirs)

  const resolveTargets = (cur: string, specs: readonly string[]): Set<string> => {
    const deps = new Set<string>()
    for (const spec of specs) {
      for (const target of resolver.resolve(cur, spec)) {
        if (target === cur || !isProductionSourceFile(target)) continue
        if (!spec.startsWith('.')) {
          const targetPkgDir = resolver.pkgDirOf(target)
          if (targetPkgDir && !reachablePkgDirs.has(targetPkgDir)) continue
        }
        deps.add(target)
      }
    }
    return deps
  }

  const headTargetsOf = (cur: string): Set<string> => {
    const pre = precomputedImports?.get(cur)
    if (pre) return resolveTargets(cur, pre.map((e) => e.spec))
    const text = readHeadFile(cur)
    if (text === null) return new Set()
    const specs = changedFiles.has(cur)
      ? extractValueImports(cur, text).map((e) => e.spec)
      : extractCandidateImportSpecsFast(text)
    return resolveTargets(cur, specs)
  }

  // Step 1: Any new cycle MUST contain at least one newly added/edited directed edge (u -> v)
  // out of `changedFiles`. Seed BFS strictly from those new edges (zero `git show` spawns on
  // the happy path); leave `u` unvisited so if BFS loops back to `u`, all of `u`'s outgoing
  // edges are explored (100% exact).
  const coarseGraph = new Map<string, Set<string>>()
  const queue: string[] = []
  const enqueued = new Set<string>()
  const visited = new Set<string>()

  for (const u of [...changedFiles].sort()) {
    let newDeps: Set<string>
    if (addedFiles?.has(u) || renamedFiles?.has(u) || !addedLinesByFile) {
      newDeps = headTargetsOf(u)
    } else {
      const addedLines = addedLinesByFile.get(u)
      if (!addedLines || addedLines.size === 0) continue
      const pre = precomputedImports?.get(u)
      const edges = pre ?? (() => {
        const t = readHeadFile(u)
        return t === null ? [] : extractValueImports(u, t)
      })()
      const touchedSpecs = edges
        .filter((e) => overlapsAddedLines(e.startLine, e.endLine, addedLines))
        .map((e) => e.spec)
      if (touchedSpecs.length === 0) continue
      newDeps = resolveTargets(u, touchedSpecs)
    }
    if (newDeps.size === 0) continue

    const uSet = coarseGraph.get(u) ?? new Set<string>()
    for (const v of newDeps) {
      uSet.add(v)
      if (!enqueued.has(v)) {
        enqueued.add(v)
        queue.push(v)
      }
    }
    coarseGraph.set(u, uSet)
  }

  // Step 2: Expand full outgoing edges from every node reachable from newly added edges.
  let cursor = 0
  while (cursor < queue.length) {
    const cur = queue[cursor++]!
    if (visited.has(cur)) continue
    visited.add(cur)

    const deps = headTargetsOf(cur)
    const existing = coarseGraph.get(cur)
    if (existing) {
      for (const d of deps) existing.add(d)
    } else {
      coarseGraph.set(cur, deps)
    }
    for (const target of deps) {
      if (!visited.has(target) && !enqueued.has(target)) {
        enqueued.add(target)
        queue.push(target)
      }
    }
  }

  const candidateCycles = findFileCycles(coarseGraph).filter((c) =>
    c.files.some((f) => changedFiles.has(f)),
  )
  if (candidateCycles.length === 0) return []

  // Phase 2: exact TS AST verification on every candidate SCC's member set.
  const verifiedCycles: FileCycle[] = []
  for (const cand of candidateCycles) {
    const candMembers = new Set(cand.files)
    const exactGraph = new Map<string, Set<string>>()
    for (const member of cand.files) {
      const text = readHeadFile(member)
      const deps = new Set<string>()
      if (text !== null) {
        for (const imp of extractValueImports(member, text)) {
          for (const target of resolver.resolve(member, imp.spec)) {
            if (target !== member && candMembers.has(target)) deps.add(target)
          }
        }
      }
      exactGraph.set(member, deps)
    }
    for (const realCyc of findFileCycles(exactGraph)) {
      if (realCyc.files.some((f) => changedFiles.has(f))) {
        verifiedCycles.push(realCyc)
      }
    }
  }
  if (verifiedCycles.length === 0) return []

  // Lazy baseline check: suppress a cycle only if every member existed at compareBase
  // and already formed an SCC containing the same members at compareBase.
  const newCycles: FileCycle[] = []
  for (const cyc of verifiedCycles) {
    const memberSet = new Set(cyc.files)
    const baseGraph = new Map<string, Set<string>>()
    let allExistedAtBase = true
    for (const member of cyc.files) {
      const baseText = readBaseFile(member)
      if (baseText === null) {
        allExistedAtBase = false
        break
      }
      const deps = new Set<string>()
      for (const imp of extractValueImports(member, baseText)) {
        for (const target of resolver.resolve(member, imp.spec)) {
          if (target !== member && memberSet.has(target)) deps.add(target)
        }
      }
      baseGraph.set(member, deps)
    }
    if (!allExistedAtBase) {
      newCycles.push(cyc)
      continue
    }
    const baseSccs = findFileCycles(baseGraph)
    const alreadyExisted = baseSccs.some(
      (b) => b.size === cyc.size && b.files.every((f, idx) => f === cyc.files[idx]),
    )
    if (!alreadyExisted) {
      newCycles.push(cyc)
    }
  }

  return newCycles
}
