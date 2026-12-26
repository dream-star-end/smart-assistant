// Compare two versioned inventories without interpreting fewer scanned inputs as a repair.
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { read } from './graph.mjs'
function index(report) {
  if (
    report.schema !== 1 ||
    report.mode !== 'inventory-only' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(report.tree) ||
    !(report.files > 0) ||
    !Array.isArray(report.pending)
  )
    throw Error('need a clean, versioned inventory')
  const keys = new Map()
  for (const row of report.pending) {
    const id = JSON.stringify([row.source, row.key])
    if (!row.source || !row.key || !(row.now > row.baseline) || keys.has(id))
      throw Error('invalid debt key')
    keys.set(id, row)
  }
  return keys
}
export function delta(prior, current) {
  const before = index(prior)
  const after = index(current)
  const changes = { new: [], increased: [], reduced: [], absent: [], unchanged: 0 }
  const blockers = []
  for (const path of [
    'arch/violations-baseline.json',
    'arch/subdomain-violations-baseline.json',
    'arch/modules.json',
    'scripts/check-architecture.ts',
    'scripts/lib/archMapUpgrades.ts',
    'scripts/lib/archGlob.mjs',
  ]) {
    if (
      (!prior.definitions?.[path] && path !== 'scripts/lib/archGlob.mjs') ||
      prior.definitions?.[path] !== current.definitions?.[path]
    )
      blockers.push(path)
  }
  if (current.files < prior.files) blockers.push('smaller-scope')
  if (current.routing?.drift?.length || current.routing?.missing?.length || !current.routing)
    blockers.push('unverified-routing')
  for (const [id, row] of after) {
    const old = before.get(id)
    if (!old) changes.new.push(row)
    else if (row.now > old.now) changes.increased.push({ ...row, prior: old.now })
    else if (row.now < old.now) changes.reduced.push({ ...row, prior: old.now })
    else changes.unchanged++
  }
  for (const [id, old] of before) if (!after.has(id)) changes.absent.push(old)
  const byModule = new Map()
  for (const row of current.pending) {
    const id = row.ownerModule ?? 'unassigned'
    if (!byModule.has(id)) byModule.set(id, { module: id, keys: 0, excess: 0, domains: new Set() })
    const entry = byModule.get(id)
    entry.keys++
    entry.excess += row.now - row.baseline
    if (row.domain) entry.domains.add(row.domain)
  }
  return {
    previousTree: prior.tree,
    tree: current.tree,
    previousCount: before.size,
    currentCount: after.size,
    mode: 'review-only',
    checkChanges: blockers,
    changes,
    queue: [...byModule.values()]
      .map((x) => ({ ...x, domains: [...x.domains] }))
      .sort((a, b) => b.keys - a.keys || a.module.localeCompare(b.module)),
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(delta(read(process.argv[2]), read(process.argv[3])), null, 2))
