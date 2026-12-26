import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

// Keep the workflow classifier authoritative. Paths are NUL-delimited stdin, never shell source.
export function classify(files, { root = '.', timeout = 60000, aggregate = false } = {}) {
  if (!files.length) return []
  const source = readFileSync(join(root, '.github/scripts/ci-commercial-paths-filter.sh'), 'utf8')
  const end = source.indexOf('\nscan_diff_range() {')
  if (end < 0 || !source.slice(0, end).includes('classify_path() {'))
    throw Error('CI classifier not recognized')
  const flags = execFileSync(
    'bash',
    [
      '-c',
      source.slice(0, end) +
        (aggregate ? '\naggregate=1\n' : '\naggregate=0\n') +
        readFileSync(join(root, 'scripts/impact/ci-areas.sh'), 'utf8'),
    ],
    {
      input: `${files.join('\0')}\0`,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout,
    },
  ).split('\n')
  if (flags.pop() !== '' || flags.length !== (aggregate ? 1 : files.length))
    throw Error('incomplete CI path sweep')
  return flags.map((s) => s.trim().split(' ').filter(Boolean))
}

// These are assignments only; a scheduled gate has not necessarily run or passed.
const lanes = {
  gateway: ['test:gateway'],
  storage: ['test:storage'],
  web_react: ['test:web-react'],
  incidents: ['check:v5:incidents'],
  protocol: ['test:protocol'],
  client_core: ['test:client-core'],
  channels: ['test:channels'],
  commercial_integ: ['test:commercial:integ:shard'],
  node_agent_go: ['build:node-agent', 'test:node-agent'],
  browser: ['test:browser'],
}
export function allocate(files, selected, options) {
  const rows = classify(files, options)
  const areas = [...new Set(rows.flat())].sort()
  const deferred = areas.filter((a) => !lanes[a]?.every((g) => selected.includes(g)))
  return {
    available: true,
    selected,
    areas,
    deferred,
    paths: options?.aggregate
      ? []
      : files.map((file, i) => ({
          file,
          deferred: rows[i].filter((a) => deferred.includes(a)),
        })),
  }
}
