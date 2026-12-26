/**
 * Report-only companion to the TS baseline. No baseline writes, no target code
 * executed. TS counts are eligibility, not a claim that the full checker ran.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { ModuleMap, productionFiles } from './check-architecture.ts'
import {
  CachedImportResolver,
  MODULES_PATH,
  extractValueImports,
  isProductionSourceFile,
  parseSourceFile,
} from './lib/incrementalHygieneArch.ts'

const external = [
  ['packages/commercial/node-agent', 'go.node-agent', 'npm run test:node-agent'],
  [
    'packages/commercial/agent-sandbox/platform-runtime/bin',
    'python.runtime',
    'runtime CLI contracts',
  ],
  ['scripts/agent-remote/drivers', 'python.drivers', 'remote driver conformance'],
] as const
const skip = new Set([
  'node_modules',
  'dist',
  'dist-types',
  'build',
  'coverage',
  '.git',
  '.cache',
  '.vite',
  '__tests__',
  '__smoke__',
  'tests',
  'test',
  'browser-tests',
  'fixtures',
  '__fixtures__',
  'generated',
  '__snapshots__',
  '__pycache__',
])

function sourceCandidates(root: string, baseline: Set<string>) {
  const found = new Set(baseline)
  const walk = (dir: string, suffix?: string) => {
    if (!existsSync(path.join(root, dir))) return
    for (const ent of readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = `${dir}/${ent.name}`
      if (ent.isDirectory() && !skip.has(ent.name)) walk(file, suffix)
      if (!ent.isFile() || baseline.has(file)) continue
      if (
        /\.(?:test|spec|node-test)\.[^.]+$|\.d\.[cm]?ts$|_test\.(?:go|py)$|^test_.*\.py$/.test(
          ent.name,
        )
      )
        continue
      // Never assume that a new implementation language is documentation.
      // These assets and existing SQL/protocol inventories have separate checks.
      if (suffix && !file.endsWith(suffix)) continue
      if (/\.(?:gitkeep|css|svg|png|webp|ico|html|json5?|jsonl|md|lock|sql|proto)$/i.test(file))
        continue
      found.add(file)
    }
  }
  for (const parent of ['apps', 'packages', 'packages/channels']) {
    if (!existsSync(path.join(root, parent))) continue
    for (const entry of readdirSync(path.join(root, parent), { withFileTypes: true })) {
      if (!entry.isDirectory() || skip.has(entry.name)) continue
      const dir = `${parent}/${entry.name}`
      walk(`${dir}/src`)
      if (parent === 'apps') walk(`${dir}/entry/src`)
    }
  }
  for (const [dir, id] of external) walk(dir, id === 'go.node-agent' ? '.go' : '.py')
  return [...found].sort()
}

function inspectImports(root: string, file: string, resolver: CachedImportResolver) {
  const text = readFileSync(path.join(root, file), 'utf8')
  const source = parseSourceFile(file, text)
  const errors = (source as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics
  if (errors?.length) return { errorCode: errors[0]!.code }
  // A dynamic specifier is not evidence of an empty dependency set.
  let dynamic = 0
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      if (!node.arguments[0] || !ts.isStringLiteralLike(node.arguments[0])) dynamic++
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  const internal = extractValueImports(file, text, source)
    .filter(({ spec }) => spec.startsWith('.') || spec.startsWith('@openclaude/'))
    .map(({ spec, startLine }) => ({
      spec,
      line: startLine,
      targets: resolver.resolve(file, spec),
    }))
  return { internal, dynamic }
}

function counts() {
  return {
    candidates: 0,
    baselineEligible: 0,
    incrementalEligible: 0,
    parsedAdditional: 0,
    specialistPending: 0,
    excludedVendor: 0,
    unknown: 0,
    unmapped: 0,
  }
}

export function architectureScope(root: string) {
  const map = new ModuleMap(JSON.parse(readFileSync(path.join(root, MODULES_PATH), 'utf8')))
  const baseline = new Set(productionFiles(root))
  const resolver = new CachedImportResolver(root)
  const totals = counts()
  const modules = new Map(
    Object.keys(map.def.modules)
      .sort()
      .map((id) => [id, counts()]),
  )
  const surfaces = new Map<string, ReturnType<typeof counts>>()
  const files = sourceCandidates(root, baseline).map((file) => {
    const special = external.find(([dir]) => file.startsWith(`${dir}/`))
    const surface = special?.[1] ?? file.split('/').slice(0, 2).join('/')
    if (!surfaces.has(surface)) surfaces.set(surface, counts())
    const ambiguous = map.ambiguous(file)
    const moduleId = ambiguous.length ? null : map.moduleOf(file)
    const groups = [totals, surfaces.get(surface)!]
    if (moduleId) groups.push(modules.get(moduleId)!)
    const inc = (key: keyof typeof totals) => {
      for (const group of groups) group[key]++
    }
    inc('candidates')
    if (!moduleId && !special) inc('unmapped')
    const incrementalEligible = isProductionSourceFile(file)
    if (incrementalEligible) inc('incrementalEligible')
    const row = {
      file,
      surface,
      moduleId,
      incrementalEligible,
      ...(ambiguous.length > 0 ? { ambiguous } : {}),
    }
    if (baseline.has(file)) {
      inc('baselineEligible')
      return { ...row, level: 'baseline-input' }
    }
    if (file.includes('/vendor/')) {
      inc('excludedVendor')
      return { ...row, level: 'excluded', reason: 'vendor' }
    }
    if (incrementalEligible) {
      const analysis = inspectImports(root, file, resolver)
      if (analysis.errorCode !== undefined) {
        inc('unknown')
        return { ...row, level: 'unknown', reason: 'parse-error', code: analysis.errorCode }
      }
      inc('parsedAdditional')
      return { ...row, level: 'value-imports', ...analysis }
    }
    const responsibility =
      special?.[2] ??
      (file.endsWith('.py') ? `${surface} Python entry + caller contract` : null) ??
      (/\.(?:java|ets|kt|cs|swift)$/.test(file) ? `${surface} native build + frame replay` : null)
    if (responsibility) {
      inc('specialistPending')
      return { ...row, level: 'specialist-pending', responsibility }
    }
    inc('unknown')
    return { ...row, level: 'unknown', reason: 'unsupported-source' }
  })
  const zeroBaselineInput = [...modules].filter(([, c]) => !c.baselineEligible).map(([id]) => id)
  const zeroInput = [...modules].filter(([, c]) => !c.candidates).map(([id]) => id)
  return {
    schema: 1,
    mode: 'scope-only',
    businessValidation: 'unverified',
    totals,
    surfaces: Object.fromEntries(surfaces),
    modules: Object.fromEntries(modules),
    zeroInput,
    zeroBaselineInput,
    files,
  }
}

function main() {
  const args = process.argv.slice(2)
  let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  let out: string | undefined
  while (args.length) {
    const flag = args.shift()
    const value = args.shift()
    if (!value || value.startsWith('--') || (flag !== '--root' && flag !== '--json'))
      throw new Error('Usage: check-architecture-scope.ts [--root <tree>] [--json <file|->]')
    if (flag === '--root') root = path.resolve(value)
    else out = value
  }
  const report = architectureScope(root)
  if (out === '-') return console.log(JSON.stringify(report))
  if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)
  const summary = (c: ReturnType<typeof counts>) =>
    `candidates=${c.candidates} TS-baseline-input=${c.baselineEligible} incremental-input=${c.incrementalEligible} extra-parsed=${c.parsedAdditional} pending=${c.specialistPending} vendor=${c.excludedVendor} unknown=${c.unknown} unmapped=${c.unmapped}`
  console.log(`[architecture-scope] ${summary(report.totals)} business=unverified`)
  for (const [id, c] of Object.entries(report.surfaces)) console.log(`  ${id} ${summary(c)}`)
  if (report.zeroBaselineInput.length)
    console.log('  modules outside TS baseline:', report.zeroBaselineInput.join(', '))
  if (report.zeroInput.length)
    console.log('  modules with no candidates:', report.zeroInput.join(', '))
  for (const row of report.files) {
    if ('reason' in row && row.level === 'unknown')
      console.log(`  unknown: ${JSON.stringify(row.file)} (${row.reason})`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
