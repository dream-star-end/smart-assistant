// Business edges complement import-based checks. The result is advice, not a test receipt.
import { createHash } from 'node:crypto'
export const digest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const uniq = (list) => [...new Set(list)].sort()
const matches = (file, pattern) =>
  pattern.endsWith('*')
    ? file.startsWith(pattern.slice(0, -1))
    : pattern.endsWith('/')
      ? file.startsWith(pattern)
      : file === pattern
const doc = (path) => /^(?:docs\/.*|[^/]+)\.(?:md|txt)$/i.test(path)
const isTest = (path) => /\/(__tests__|tests?|browser-tests)\/|\.(test|spec)\.[^.]+$/.test(path)
export function paths(list) {
  if (!Array.isArray(list)) throw Error('expected a path list')
  const changed = list.map((p) => {
    if (
      typeof p !== 'string' ||
      !p ||
      p.includes('\0') ||
      p.startsWith('/') ||
      p.split('/').includes('..')
    )
      throw Error('invalid changed path; scope unknown')
    return p.replace(/^\.\//, '')
  })
  return uniq(changed)
}
export function validate(map) {
  if (map?.schema !== 1 || !map.flows?.length || !Array.isArray(map.artifacts))
    throw Error('invalid business map')
  const ids = new Set()
  for (const row of [...map.flows, ...map.artifacts]) {
    if (!/^[a-z0-9.-]+$/i.test(row.id) || ids.has(row.id))
      throw Error('duplicate/invalid contract ID')
    ids.add(row.id)
    const fields = row.inputs
      ? ['inputs']
      : ['paths', 'keywords', 'targets', 'reads', 'writes', 'tests']
    for (const f of fields) {
      if (!Array.isArray(row[f]) || !row[f].every((x) => typeof x === 'string' && x.trim()))
        throw Error(`invalid ${row.id}.${f}`)
    }
    // Exact consumer leaves may opt into a journey, never downgrade a writer.
    if (row.readerPaths !== undefined) {
      const r = row.readerPaths
      if (
        row.inputs ||
        !Array.isArray(r) ||
        new Set(r).size !== r.length ||
        r.some((file) =>
          typeof file !== 'string' ||
          !file.trim() ||
          /[*\\\0]/.test(file) ||
          file.split('/').some((p) => !p || p === '.' || p === '..') ||
          row.tests.includes(file) ||
          isTest(file) ||
          row.paths.some((p) => matches(file, p)),
        )
      ) throw Error(`invalid ${row.id}.readerPaths`)
    }
    if (row.inputs) {
      if (!row.inputs.length || !row.output) throw Error('missing artifact input/output')
    } else if (
      !row.paths.length ||
      !row.targets.length ||
      !row.tests.length ||
      !row.expect ||
      !row.counterexample
    ) {
      throw Error(`incomplete flow ${row.id}`)
    }
  }
  for (const f of map.flows)
    for (const key of f.reads) {
      if (!map.flows.some((other) => other.writes.includes(key)))
        throw Error(`unowned contract ${key}`)
    }
  return map
}

// Test paths exercise flows but do not write the associated production state.
// One hop from an actual writer to its consumers; not a transitive global lock.
export function analyze(map, input, { intent = '', previous, dependents = [] } = {}) {
  const files = paths(input)
  const triggers = new Map()
  const basis = new Map()
  const priority = { direct: 0, consumer: 1, import: 2, intent: 3 }
  const unknown = []
  const reads = new Set()
  const writes = new Set()
  const removed = new Set()
  const lookup = new Map(map.flows.map((f) => [f.id, f]))
  const versions = previous ? [map, previous] : [map]
  // A removed downstream/imported contract is just as important as a removed
  // direct match. Keep both snapshots, without promoting hints to writers.
  const add = (flow, reason, kind) => {
    const next = lookup.get(flow.id)
    if (!next) {
      removed.add(flow.id)
      return
    }
    if (flow !== next)
      for (const target of flow.targets)
        if (!next.targets.includes(target)) removed.add(`${flow.id}:${target}`)
    if (!basis.has(flow.id) || priority[kind] < priority[basis.get(flow.id)])
      basis.set(flow.id, kind)
    if (!triggers.has(flow.id)) triggers.set(flow.id, new Set())
    triggers.get(flow.id).add(reason)
  }
  for (const file of files) {
    let known = false
    for (const version of versions)
      for (const f of version.flows) {
        const reader = f.readerPaths?.includes(file)
        if (!reader && !f.tests.includes(file) && !f.paths.some((p) => matches(file, p))) continue
        const readOnly = reader || f.tests.includes(file) || isTest(file)
        if (version === map) known = true
        add(f, file, 'direct')
        for (const key of f.reads) reads.add(key)
        for (const key of f.writes) (readOnly ? reads : writes).add(key)
      }
    if (!known && !doc(file)) unknown.push(file)
  }
  for (const version of versions) {
    for (const f of version.flows) {
      for (const read of f.reads) if (writes.has(read)) add(f, `consumer:${read}`, 'consumer')
      for (const link of dependents)
        if (
          f.paths.some((p) => matches(link, p)) ||
          f.tests.includes(link) ||
          f.readerPaths?.includes(link)
        )
          add(f, `import:${link}`, 'import')
      if (
        version === map && intent &&
        (intent === f.id || f.keywords.some((k) => intent.toLowerCase().includes(k.toLowerCase())))
      )
        add(f, 'intent', 'intent')
    }
  }
  const artifacts = uniq(
    versions.flatMap((v) =>
      v.artifacts
        .filter((a) =>
          files.some((p) => p === a.output || a.inputs.some((prefix) => matches(p, prefix))),
        )
        .map((a) => a.output),
    ),
  )
  const flows = map.flows
    .filter((f) => triggers.has(f.id))
    .map((f) => ({
      id: f.id,
      title: f.title,
      basis: basis.get(f.id),
      reasons: [...triggers.get(f.id)],
      journey: f.journey,
      identity: f.identity,
      tests: f.tests,
      targets: f.targets,
      expect: f.expect,
      counterexample: f.counterexample,
    }))
  // Display order only: do not remove targets or change the shared model.
  flows.sort((a, b) => priority[a.basis] - priority[b.basis])
  const required = flows.flatMap((f) =>
    f.targets.map((target) => ({
      key: `${f.id}:${target}`,
      assertion: f.expect,
      negative: f.counterexample,
    })),
  )
  return {
    files,
    flows,
    required,
    unknown,
    removed: [...removed],
    artifacts,
    reads: [...reads],
    writes: [...writes],
  }
}

const common = (left, right) => {
  const r = new Set(right)
  return left.filter((x) => r.has(x))
}
export function compare(a, b) {
  const files = common(a.files, b.files)
  const artifacts = common(a.artifacts, b.artifacts)
  const writers = common(a.writes, b.writes)
  const consumers = uniq([...common(a.reads, b.writes), ...common(a.writes, b.reads)])
  const action = files.length
    ? 'serialize-files'
    : artifacts.length
      ? 'serialize-proof'
      : writers.length || consumers.length
        ? 'joint-replay'
        : a.unknown.length || b.unknown.length || a.removed.length || b.removed.length
          ? 'unknown'
          : 'independent'
  return { action, files, artifacts, writers, consumers }
}
