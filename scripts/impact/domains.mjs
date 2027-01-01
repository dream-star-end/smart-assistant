// Domain routes are a fallback, not a new test gate. The precise contract always wins.
// Keep the same glob precedence as the architectural checker. Never import its full AST on a hot path.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { globToRegExp, specificity } from '../lib/archGlob.mjs'

export const domainPath = 'arch/business-domains.json'
export const modulesPath = 'arch/modules.json'
const source = /\.(?:[cm]?[jt]s|[jt]sx|java|ets|kt|cs|swift|py|go)$/
const excluded =
  /\/(?:vendor|__tests__|browser-tests|test|tests)\/|\.(?:test|spec|node-test|d)\.[^.]+$|_test\.(?:go|py)$|\/test_[^/]+\.py$/
const group = (p) => p.split('/', 2).join('/')
export function makeIndex(definition, catalog) {
  if (definition?.schema !== 1 || catalog?.schema !== 1 || !catalog.domains?.length)
    throw Error('bad impact domains')
  const moduleDefs = new Map(Object.entries(definition.modules))
  for (const [id, rule] of Object.entries(catalog.special)) {
    if (moduleDefs.has(id)) throw Error('duplicate specialist module')
    moduleDefs.set(id, rule)
  }
  const contracts = new Map()
  const owners = new Map()
  const tests = new Map()
  const references = new Map()
  for (const row of catalog.domains) {
    if (!/^[a-z][a-z0-9.-]+$/.test(row.id) || contracts.has(row.id))
      throw Error('duplicate/invalid domain')
    for (const name of ['title', 'journey', 'expect', 'counterexample'])
      if (!row[name]?.trim()) throw Error('missing domain assertion')
    for (const name of ['modules', 'targets', 'tests', 'keywords']) {
      const values = row[name]
      if (
        !Array.isArray(values) ||
        !values.length ||
        values.some((v) => typeof v !== 'string' || !v.trim())
      )
        throw Error(`invalid domain field: ${row.id}.${name}`)
      if (new Set(values).size !== values.length)
        throw Error(`duplicate domain entry: ${row.id}.${name}`)
    }
    // Fixtures select their owner's existing checks. They are neither runnable
    // tests nor evidence, and may not claim a production source as a test.
    const fixtures = row.fixtures === undefined ? [] : row.fixtures
    if (
      !Array.isArray(fixtures) ||
      new Set(fixtures).size !== fixtures.length ||
      fixtures.some((p) =>
        typeof p !== 'string' ||
        !p.startsWith('packages/web-react/browser-tests/') ||
        !p.endsWith('.tsx') ||
        p.split('/').some((part) => !part || part === '.' || part === '..') ||
        row.tests.includes(p)
      )
    ) throw Error('invalid domain fixtures: ' + row.id)
    // Adjacent evaluation guides and manifests only route to a domain.
    // They cannot stand in for a runnable test, a production source or proof.
    const refs = row.references === undefined ? [] : row.references
    if (
      !Array.isArray(refs) ||
      new Set(refs).size !== refs.length ||
      refs.some((p) =>
        typeof p !== 'string' ||
        !/^[\w.@+-]+(?:\/[\w.@+-]+)+\.(?:md|json)$/.test(p) ||
        p.split('/').some((part) => part === '.' || part === '..') ||
        row.tests.includes(p) || references.has(p)
      )
    ) throw Error(`invalid domain references: ${row.id}`)
    for (const path of refs) references.set(path, row)
    for (const p of [...row.tests, ...fixtures]) {
      if (!/^[\w./@+-]+$/.test(p) || p.startsWith('/') || p.split('/').includes('..'))
        throw Error(`invalid test path: ${p}`)
      if (!tests.has(p)) tests.set(p, [])
      tests.get(p).push(row)
    }
    for (const id of row.modules) {
      if (owners.has(id)) throw Error(`duplicate module owner: ${id}`)
      owners.set(id, row)
    }
    contracts.set(row.id, row)
  }
  // Retired registrations in a working diff are observed, not silently credited.
  const unowned = [...moduleDefs.keys()].filter((id) => !owners.has(id))
  const retired = [...owners.keys()].filter((id) => !moduleDefs.has(id))
  const buckets = new Map()
  for (const [id, rule] of moduleDefs) {
    for (const pattern of rule.match) {
      const parts = pattern.split('/')
      const prefix = parts.length > 2 && !group(pattern).includes('*') ? group(pattern) : '*'
      if (!buckets.has(prefix)) buckets.set(prefix, [])
      buckets.get(prefix).push({ id, score: specificity(pattern), pattern: globToRegExp(pattern) })
    }
  }
  function locate(file) {
    if (!source.test(file) || excluded.test(file)) return null
    let best = -1
    let module = null
    for (const prefix of [group(file), '*']) {
      for (const rule of buckets.get(prefix) ?? []) {
        if (rule.score < best || !rule.pattern.test(file)) continue
        if (rule.score === best) {
          if (rule.id !== module) module = null
          continue
        }
        module = rule.id
        best = rule.score
      }
    }
    const entry = owners.get(module)
    return entry ? { module, entry } : null
  }
  // An exact subscriber on a shared shell is not the whole product surface.
  // Only named source files can retain both routes; never widen a directory.
  const sharedEntries = new Map()
  for (const row of contracts.values()) {
    if (row.sharedEntries === undefined) continue
    if (!Array.isArray(row.sharedEntries)) throw Error('invalid shared entry list')
    for (const file of row.sharedEntries) {
      if (
        typeof file !== 'string' || !/^[\w.@+-]+(?:\/[\w.@+-]+)+$/.test(file) ||
        file.split('/').some(s => s === '.' || s === '..') ||
        sharedEntries.has(file) || locate(file)?.entry.id !== row.id
      ) throw Error(`invalid shared entry: ${row.id}`)
      sharedEntries.set(file, row)
    }
  }
  return { contracts, tests, references, sharedEntries, locate, unowned, retired }
}
export function loadIndex(root = '.') {
  const read = (f) => JSON.parse(readFileSync(join(root, f), 'utf8'))
  return makeIndex(read(modulesPath), read(domainPath))
}
export function route(index, plan, { previous, intent = '' } = {}) {
  const touched = new Map()
  const hints = []
  const retired = new Set()
  const unmatched = []
  const attach = (entry, reason) => {
    if (!touched.has(entry.id)) touched.set(entry.id, { ...entry, reasons: [] })
    touched.get(entry.id).reasons.push(reason)
  }
  for (const file of plan.unknown) {
    const now = index.locate(file)
    if (now) {
      attach(now.entry, file)
      hints.push({ file, module: now.module, domain: now.entry.id })
    } else if (index.tests.has(file)) {
      for (const test of index.tests.get(file)) attach(test, file)
      hints.push({ file, testOnly: true })
    } else if (index.references.has(file)) {
      const ref = index.references.get(file)
      attach(ref, file)
      hints.push({ file, domain: ref.id, referenceOnly: true })
    } else unmatched.push(file)
  }
  const changed = new Set(plan.files)
  for (const [file, entry] of index.sharedEntries) {
    if (changed.has(file) && !plan.unknown.includes(file)) attach(entry, file)
  }
  if (previous) {
    for (const [file, entry] of previous.sharedEntries) {
      if ((changed.has(file) || changed.has(domainPath)) && index.sharedEntries.get(file)?.id !== entry.id)
        retired.add(entry.id)
    }
    for (const file of plan.files) {
      // Retiring a fixture, reference or test must not be hidden by a new
      // source mapping. Former targets remain visible even after reclassification.
      const owners = (ix) => [
        ix.locate(file)?.entry, ix.references.get(file), ...(ix.tests.get(file) ?? []),
      ].filter(Boolean)
      const current = owners(index)
      for (const earlier of owners(previous)) {
        const kept = current.find((r) => r.id === earlier.id)
        if (!kept) retired.add(earlier.id)
        else
          for (const target of earlier.targets)
            if (!kept.targets.includes(target)) retired.add(`${earlier.id}:${target}`)
      }
    }
  }
  if (intent && !plan.files.length && !plan.flows.length) {
    const normalized = intent.toLowerCase()
    for (const entry of index.contracts.values())
      if (entry.id === intent || entry.keywords.some((k) => normalized.includes(k.toLowerCase())))
        attach(entry, 'intent')
  }
  return {
    routes: [...touched.values()],
    hints,
    unmatched,
    retired: [...retired],
    unowned: index.unowned,
    stale: index.retired,
  }
}

// Reconcile all candidates with the original scanner. Not on the local quick path.
export function coverage(index, flowMap, rows, analyze) {
  const missing = []
  const drift = []
  const entries = rows.map((r) => {
    if (r.level === 'excluded') return { file: r.file, kind: 'excluded', reason: r.reason }
    const owner = index.locate(r.file)
    if (!owner) missing.push(r.file)
    else if (owner.module !== (r.moduleId ?? r.surface)) drift.push(r.file)
    const exact = analyze(flowMap, [r.file]).flows.map((f) => f.id)
    return {
      file: r.file,
      domain: owner?.entry.id ?? null,
      module: owner?.module ?? null,
      exact,
      kind: !owner ? 'unknown' : exact.length ? 'direct' : 'domain-only',
      depth: r.level,
    }
  })
  const count = (kind) => entries.filter((e) => e.kind === kind).length
  return {
    candidates: rows.length,
    direct: count('direct'),
    domainOnly: count('domain-only'),
    excluded: count('excluded'),
    unowned: index.unowned,
    stale: index.retired,
    missing,
    drift,
    entries,
  }
}
