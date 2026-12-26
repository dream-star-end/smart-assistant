// Offline snapshot. Read executable definitions, not a second hard-coded gate list.
// Never adjust the ratchet. A rule hit is not an adjudicated business defect.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { check, compare, ModuleMap, RULE_REMEDIATION, tally } from '../check-architecture.ts'
import { CORE_GOVERNANCE_GATES, LEGACY_GOVERNANCE_GATES } from '../run-governance-fast.ts'
import { architectureScope } from '../check-architecture-scope.ts'
import { coverage, loadIndex } from './domains.mjs'
import { git, read } from './graph.mjs'
import { analyze, validate } from './plan.mjs'

const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const gates = (list) => list.map((x) => ({ ...x, sha256: hash(x.script) }))
const map = new ModuleMap(read('arch/modules.json'))
const flowMap = validate(read('arch/business-flows.json'))
const snapshot = () =>
  git('status', '--porcelain', '-z', '--untracked-files=all')
    ? null
    : git('rev-parse', 'HEAD^{tree}').trim()
const tree = snapshot()
const res = check(process.cwd(), map)
const index = loadIndex()
const routing = coverage(index, flowMap, architectureScope(process.cwd()).files, analyze)
const pending = []
const stale = []
for (const [baseline, entries] of [
  ['arch/violations-baseline.json', res.violations],
  ['arch/subdomain-violations-baseline.json', res.subdomainViolations],
]) {
  const input = read(baseline)
  if (input.schema !== 1 || !input.entries) throw Error('invalid baseline')
  const delta = compare(input.entries, tally(entries))
  for (const item of delta.stale) stale.push({ source: baseline, ...item })
  for (const item of delta.grown) {
    const [rule, file] = item.key.split('|')
    const owner = map.ambiguous(file).length ? null : map.moduleOf(file)
    const remedy = RULE_REMEDIATION[rule]
    pending.push({
      source: baseline,
      ...item,
      ownerModule: owner ?? null,
      domain: index.locate(file)?.entry.id ?? null,
      contractIds: analyze(flowMap, [file]).flows.map((f) => f.id),
      status: 'unreviewed',
      action: remedy?.fix ?? 'Verify the dependency and rule with the module maintainer',
    })
  }
}
const definitions = [
  'scripts/run-governance-fast.ts',
  'scripts/check-architecture.ts',
  'scripts/lib/archMapUpgrades.ts',
  'arch/modules.json',
  'arch/business-flows.json',
  'arch/violations-baseline.json',
  'arch/subdomain-violations-baseline.json',
  'scripts/impact/inventory.mjs',
  'scripts/impact/domains.mjs',
  'scripts/lib/archGlob.mjs',
  'arch/business-domains.json',
]
const workflows = ['.github/workflows/v5-ci.yml', '.github/workflows/v5-governance-slow.yml'].map(
  (file) => {
    const lines = readFileSync(file, 'utf8').split('\n')
    const start = lines.findIndex((s) => /^on:/.test(s))
    if (start < 0) throw Error('workflow trigger unknown')
    const end = lines.findIndex((s, i) => i > start && /^\S/.test(s) && !s.startsWith('#'))
    return {
      file,
      sha256: hash(file),
      trigger: lines
        .slice(start, end < 0 ? undefined : end)
        .join('\n')
        .trim(),
      callSites: lines.flatMap((line, i) =>
        /npm run (?:check:governance:fast|impact:inventory)/.test(line)
          ? [{ line: i + 1, invocation: line.trim() }]
          : [],
      ),
    }
  },
)
const report = {
  schema: 1,
  mode: 'inventory-only',
  routing,
  definitions: Object.fromEntries(definitions.map((p) => [p, hash(p)])),
  workflows,
  core: gates(CORE_GOVERNANCE_GATES),
  legacyExtra: gates(LEGACY_GOVERNANCE_GATES),
  files: res.files,
  edges: res.edges,
  fileCycles: res.fileCycles.length,
  unassigned: pending.filter((x) => !x.ownerModule).length,
  pending,
  stale,
}
if (tree !== snapshot()) throw Error('tree changed during inventory')
console.log(JSON.stringify({ tree, ...report }, null, 2))
