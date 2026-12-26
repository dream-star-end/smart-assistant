import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
export const git = (...args) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 12000,
  })
export const nul = (s) => s.split('\0').filter(Boolean)
export const read = (p) => JSON.parse(readFileSync(p, 'utf8'))
export const revision = (name) =>
  git('rev-parse', '--verify', '--end-of-options', `${name}^{commit}`).trim()

// Advisory reverse index, not an AST proof. Never execute source from the compared revision.
export function linkedTests(files, flows, couplings, incidents) {
  const hits = new Set(files.concat(flows.flatMap((f) => f.tests)))
  const parents = new Set()
  for (const file of hits) {
    const segments = file.split('/')
    while (segments.length > 3) {
      segments.pop()
      const dir = segments.join('/')
      if (parents.has(dir)) break
      parents.add(dir)
    }
  }
  const gates = Object.entries(couplings.byGate)
    .filter(([, targets]) => targets.some((p) => hits.has(p) || parents.has(p.replace(/\/$/, ''))))
    .map(([name]) => name)
  return {
    gates,
    incidents: incidents.incidents
      .filter((i) => i.regressions.some((r) => hits.has(r.path)))
      .map((i) => i.id),
  }
}
const ext = /\.(?:[cm]?[jt]sx?)$/
const stem = (p) => p.replace(ext, '').replace(/\/index$/, '')
function resolve(source, spec) {
  if (spec.startsWith('.')) return stem(posix.join(posix.dirname(source), spec))
  const m = /^@openclaude\/([^/]+)(.*)$/.exec(spec)
  if (m) return stem(`packages/${m[1]}/src${m[2]}`)
}
// Look up direct value/type/import/export consumers on both sides of moves and deletions.
// Bound the scan; the caller must surface omissions, never silently substitute "none".
export function consumers(files, base) {
  const targets = new Set(
    files.filter((p) => ext.test(p) && /^(packages|apps)\//.test(p)).map(stem),
  )
  if (files.some((p) => /[\r\n]/.test(p))) return { paths: [], coverage: 'index-unavailable' }
  if (!targets.size) return { paths: [], coverage: 'not-applicable' }
  if (targets.size > 64) return { paths: [], coverage: 'broad-diff-use-domain-tests' }
  const found = new Set()
  const names = [...new Set([...targets].map((p) => posix.basename(p)))]
  for (const ref of base ? [base, null] : [null]) {
    let result
    try {
      result = git(
        'grep',
        '-I',
        '--threads=2',
        '-n',
        '-F',
        ...names.flatMap((n) => ['-e', `/${n}`]),
        ...(ref ? [ref] : []),
        '--',
        'packages/*/src/*.ts',
        'packages/*/src/*.tsx',
        'apps/*/src/*.mjs',
        'apps/*/src/*.js',
      )
    } catch (e) {
      if (e.status === 1) continue
      return { paths: [...found], coverage: 'index-unavailable' }
    }
    for (const line of result.split('\n')) {
      const m = /^([^:]+):\d+:(.*)$/.exec(ref ? line.slice(ref.length + 1) : line)
      if (!m || files.includes(m[1])) continue
      for (const match of m[2].matchAll(
        /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"]([^'"]+)['"]/g,
      )) {
        if (targets.has(resolve(m[1], match[1]))) found.add(m[1])
      }
    }
  }
  return { paths: [...found].sort(), coverage: 'direct-literal-hints' }
}
