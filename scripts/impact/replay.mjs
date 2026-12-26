// Compare the actual fast selector and the actual CI classifier. Never invoke the gates here.
import { loadIndex } from './domains.mjs'
import { classify } from './ci.mjs'
import { selectGates } from '../select-gates.ts'
import { git, nul, read } from './graph.mjs'
import { analyze, validate } from './plan.mjs'

const files = nul(git('ls-files', '-z', '--cached', '--others', '--exclude-standard'))
const flags = classify(files)
const map = validate(read('arch/business-flows.json'))
const index = loadIndex()
const groups = [
  [
    'shared',
    'packages/client-core/src/',
    [
      'test:client-core',
      'test:web-react',
      'test:browser',
      'test:desktop:conformance',
      'test:mobile:conformance',
      'typecheck',
    ],
    ['client_core', 'web_react', 'incidents', 'browser'],
  ],
  [
    'protocol',
    'packages/protocol/src/',
    ['test:protocol', 'test:client-core', 'test:browser'],
    ['protocol', 'client_core', 'browser'],
  ],
  ['cli', 'packages/cli/src/', ['test:cli'], ['gateway']],
  [
    'go',
    'packages/commercial/node-agent/',
    ['test:node-agent', 'build:node-agent'],
    ['node_agent_go'],
  ],
].map(([id, prefix, fast, ci]) => ({ id, prefix, fast, ci, count: 0 }))
const misses = []
const distribution = new Map()
let unknown = 0
let domainOnly = 0
let deferredBrowser = 0
for (const [n, file] of files.entries()) {
  const gates = selectGates([file]).selected
  const ci = flags[n]
  const p = analyze(map, [file])
  const route = index.locate(file)
  if (p.unknown.length) {
    unknown++
    if (route) domainOnly++
  }
  if (ci.includes('browser') && !gates.includes('test:browser')) deferredBrowser++
  const bucket = JSON.stringify([gates, ci, p.flows.map((f) => f.id), route?.entry.id ?? null])
  if (!distribution.has(bucket)) distribution.set(bucket, [])
  distribution.get(bucket).push(file)
  if (
    !/\.(?:ts|tsx|mts|go)$/.test(file) ||
    /\/(__tests__|tests?|__fixtures__|fixtures)\/|\.(?:d|test|spec)\.tsx?$|_test\.go$/.test(file)
  )
    continue
  for (const row of groups)
    if (file.startsWith(row.prefix)) {
      row.count++
      const missing = [
        ...row.fast.filter((g) => !gates.includes(g)),
        ...row.ci.filter((g) => !ci.includes(g)),
      ]
      if (missing.length) misses.push({ file, missing })
    }
}
const empty = groups.filter((x) => !x.count).map((x) => x.id)
const result = {
  pathCount: files.length,
  unknown,
  domainOnly,
  unowned: index.unowned,
  retired: index.retired,
  deferredBrowser,
  groups,
  empty,
  misses,
  buckets: [...distribution].map(([key, paths]) => ({
    count: paths.length,
    selection: JSON.parse(key),
    paths,
  })),
}
console.log(JSON.stringify(result, null, 2))
if (empty.length || misses.length) process.exitCode = 1
