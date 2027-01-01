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
const stem = (p) => p.replace(/\/$/, '').replace(ext, '').replace(/\/index$/, '')
function resolve(source, spec) {
  if (/^\.{1,2}(?:\/|$)/.test(spec)) return stem(posix.join(posix.dirname(source), spec))
  const m = /^@openclaude\/([^/]+)(.*)$/.exec(spec)
  if (m) return stem(`packages/${m[1]}/src${m[2]}`)
}

// Directory index imports need not mention 'index', 'src' or even a directory name.
function terms(files) {
  const names = new Set()
  for (const file of files) {
    names.add(`/${posix.basename(stem(file))}`)
    if (!file.replace(ext, '').endsWith('/index')) continue
    const pkg = /^packages\/([^/]+)\/src$/.exec(stem(file))
    if (pkg) names.add(`@openclaude/${pkg[1]}`)
    for (const token of ['/index', ".'", '."', "./'", './"']) names.add(token)
  }
  return [...names].flatMap((n) => ['-e', n])
}
const sources = ['packages', 'apps'].flatMap((root) =>
  ['[jt]s', '[jt]sx', '[cm][jt]s'].map((suffix) => `${root}/*/src/*.${suffix}`),
)
// Keep this an offline hint: no dependency installation, code evaluation or full AST scan.
// Skip ordinary comments and quoted examples, but preserve JSDoc type imports such
// as @returns {import('...').Type} on the desktop host.
const literals = new RegExp([
  /\/\/[^\n]*|\/\*(?!\*\s*@\w+\s+\{)[\s\S]*?(?:\*\/|$)/.source,
  /(?:\bfrom|\bimport\s*\(?|\brequire\s*\()\s*(['"])([^'"\r\n]+)\1(?!\s*\+)/.source,
  /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\\r\n])*`/.source,
].join('|'), 'g')

// Look up direct value/type/import/export consumers on both sides of moves and deletions.
// Bound the scan; the caller must surface omissions, never silently substitute "none".
export function consumers(files, base) {
  const changed = files.filter((p) => ext.test(p) && /^(packages|apps)\//.test(p))
  const targets = new Set(changed.map(stem))
  if (files.some((p) => /[\r\n]/.test(p))) return { paths: [], coverage: 'index-unavailable' }
  if (!targets.size) return { paths: [], coverage: 'not-applicable' }
  if (targets.size > 64) return { paths: [], coverage: 'broad-diff-use-domain-tests' }
  const found = new Set()
  const patterns = terms(changed)
  for (const ref of base ? [base, null] : [null]) {
    let result
    try {
      result = git(
        'grep', '-I', '--threads=2', '--no-color', '-z', '-n', '-B', '3', '-F',
        ...patterns, ...(ref ? [ref] : []), '--', ...sources,
      )
    } catch (e) {
      if (e.status === 1) continue
      return { paths: [...found], coverage: 'index-unavailable' }
    }
    // NUL fields preserve Unicode and colons. Never join noncontiguous lines or two files.
    let file
    let last
    let block = []
    const flush = () => {
      if (!block.length) return
      for (const m of block.join('\n').matchAll(literals)) {
        if (m[2] && targets.has(resolve(file, m[2]))) found.add(file)
      }
      block = []
    }
    for (const line of result.split('\n')) {
      if (!line || line === '--') continue
      const m = /^([^\0]+)\0(\d+)\0([\s\S]*)$/.exec(line)
      if (!m) return { paths: [...found], coverage: 'index-unavailable' }
      const path = ref ? m[1].slice(ref.length + 1) : m[1]
      if (files.includes(path)) continue
      if (path !== file || Number(m[2]) !== last + 1) flush()
      file = path
      last = Number(m[2])
      block.push(m[3])
    }
    flush()
  }
  return { paths: [...found].sort(), coverage: 'direct-literal-hints' }
}
