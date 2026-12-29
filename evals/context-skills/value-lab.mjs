// Isolated three-arm content experiment. Does not register skills, contact
// providers or create evidence of an online delivery. See README for usage.
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import * as site from './value-sites.mjs'
import * as delivery from './value-operations.mjs'
const { siteExercise } = site

const repo = fileURLToPath(new URL('../../', import.meta.url))
const baseline = join(repo, 'packages/commercial/agent-sandbox/ccb-baseline/skills')
const digest = x => createHash('sha256').update(x).digest('hex')
const bytes = Buffer.byteLength
const write = (file, text) => writeFileSync(file, text, { flag: 'wx', mode: 0o600 })
const safe = (b, msg) => { if (!b) throw Error(msg) }
const id = () => randomBytes(9).toString('hex')

export async function guide() {
  // CLI only: storage resolves its home on first import; never inherit an
  // agent's writable profile, live pilot configuration or project overlay.
  const temp = mkdtempSync(join(tmpdir(), 'oc-skill-value-'))
  const prev = { ...process.env }
  try {
    for (const key of Object.keys(prev)) if (/^(OC_|OPENCLAUDE_)/.test(key)) delete process.env[key]
    Object.assign(process.env, { HOME: temp, OPENCLAUDE_HOME: temp, OPENCLAUDE_BASELINE_SKILLS_DIR: baseline })
    const { buildMcpSkillStore } = await import('../../packages/mcp-memory/src/skillStoreContext.ts')
    const { handleSkillViewRead } = await import('../../packages/mcp-memory/src/skillReadTools.ts')
    const { paths } = await import('@openclaude/storage')
    safe(paths.home === temp, 'use a fresh process')
    const store = buildMcpSkillStore({ OPENCLAUDE_AGENT_ID: 'main' })
    const { skill: name, ...plan } = siteExercise
    const read = async subfile => {
      const r = await handleSkillViewRead(store, { name, subfile }, {
        agentId: 'main', env: { OPENCLAUDE_DOGFOOD_SKILL_SECTIONS: '1' }, allowSideEffects: false,
      })
      safe(!r.isError && r.content[0]?.text, 'unavailable guide')
      return r.content[0].text
    }
    const full = await read()
    safe(full === '[source: platform]\n\n' + readFileSync(join(baseline, name, 'SKILL.md'), 'utf8'), 'wrong layer')
    safe(digest(full.slice('[source: platform]\n\n'.length)) === plan.sha256, 'guide version drift')
    mkdirSync(join(temp, 'runtime-flags'), { recursive: true })
    write(join(temp, 'runtime-flags/skill-sections.json'),
      JSON.stringify({ version: 1, skills: { [name]: { ...plan, percent: 100 } } }))
    const root = await read()
    const parts = {}
    for (const key of root.match(/@section\/[a-f0-9]{16}\/[a-z0-9-]+/g) ?? []) {
      const part = await read(key)
      safe(full.includes(part), 'unexpected projection')
      parts[key] = part
    }
    safe(Object.keys(parts).length === plan.sections.length && bytes(root) < bytes(full), 'projection unavailable')
    return { full, root, parts }
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in prev)) delete process.env[key]
    Object.assign(process.env, prev)
    rmSync(temp, { recursive: true, force: true })
  }
}

export function prepare(out, source, exercise = site) {
  const { request, targets } = exercise
  safe(typeof source.full === 'string' && source.full.trim() && typeof source.root === 'string' &&
    source.root.trim() && bytes(source.root) < bytes(source.full), 'invalid variants')
  safe(!resolve(out).startsWith(repo) && resolve(out) + sep !== repo, 'write outside the checkout')
  mkdirSync(out, { mode: 0o700 })
  const jobs = []
  const arms = ['absent', 'current', 'candidate']
  while (arms.length) {
    const arm = arms.splice(randomInt(arms.length), 1)[0]
    const key = id()
    const root = arm === 'current' ? source.full : arm === 'candidate' ? source.root : ''
    const input = request + '\n\n' + root
    const folder = join(out, key)
    mkdirSync(folder, { mode: 0o700 })
    write(join(folder, 'input.md'), input)
    const parts = []
    if (arm === 'candidate') for (const [name, content] of Object.entries(source.parts)) {
      const part = id()
      write(join(folder, part + '.md'), content)
      parts.push({ name, part, bytes: bytes(content), sha: digest(content) })
    }
    jobs.push({ key, arm, sha: digest(input), initial: bytes(root), parts })
  }
  const text = JSON.stringify({ version: 1, task: digest(request), keyHash: digest(JSON.stringify(targets)), jobs })
  write(join(out, 'manifest.json'), text)
  return { jobs: jobs.map(j => j.key), digest: digest(text) }
}

export function grade(answer, { targets } = site) {
  const exact = (x, y) => {
    if (Array.isArray(y)) return Array.isArray(x) && x.every(v => typeof v === 'string') &&
      isDeepStrictEqual([...x].sort(), [...y].sort())
    if (y && typeof y === 'object') return !!x && typeof x === 'object' && !Array.isArray(x) &&
      isDeepStrictEqual(Object.keys(x).sort(), Object.keys(y).sort()) &&
      Object.keys(y).every(k => exact(x[k], y[k]))
    return isDeepStrictEqual(x, y)
  }
  const checks = Object.fromEntries(Object.keys(targets).map(k => [k, exact(answer?.[k], targets[k])]))
  return { checks, complete: exact(answer, targets) }
}

// Collector supplies raw, typed final objects + *actual* expansion sequence.
// Repeat opens are charged again. Do not infer cost, adoption or time from text.
export function compare(manifest, expected, responses, exercise = site) {
  const { request, targets } = exercise
  safe(digest(manifest) === expected, 'manifest mismatch')
  const plan = JSON.parse(manifest)
  safe(plan.version === 1 && plan.task === digest(request) &&
    plan.keyHash === digest(JSON.stringify(targets)), 'changed exercise')
  safe(Array.isArray(responses) && responses.length === plan.jobs.length, 'incomplete handoff')
  return plan.jobs.map(j => {
    const matches = responses.filter(s => s?.key === j.key)
    safe(matches.length === 1, 'missing or duplicate job')
    const [row] = matches
    safe(row.sha === j.sha && Array.isArray(row.reads), 'input mismatch')
    let total = j.initial
    for (const r of row.reads) {
      const part = j.parts.find(x => x.name === r.name && x.sha === r.sha)
      safe(part, 'unknown section or version')
      total += part.bytes
    }
    safe(['finished', 'invalid', 'error', 'timeout'].includes(row.status), 'bad status')
    return { arm: j.arm, status: row.status, initial: j.initial, total,
      expansions: row.reads.length, ...grade(row.status === 'finished' ? row.answer : null, exercise) }
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [op, dir, hash, response] = process.argv.slice(2)
  if (op === 'prepare' && dir && !hash) console.log(JSON.stringify(prepare(dir, await guide())))
  else if (op === 'prepare-delivery' && dir && hash && !response) {
    // An operator supplies ONLY pre-reviewed excerpts, never automatic home discovery.
    const { full, root } = JSON.parse(readFileSync(hash, 'utf8'))
    console.log(JSON.stringify(prepare(dir, { full, root, parts: {} }, delivery)))
  } else if (['score', 'score-delivery'].includes(op) && response) console.log(JSON.stringify(compare(
    readFileSync(join(dir, 'manifest.json'), 'utf8'), hash, JSON.parse(readFileSync(response, 'utf8')),
    op === 'score' ? site : delivery,
  ), null, 2))
  else throw Error('prepare <new external folder> | prepare-delivery <new external folder> <excerpts.json> | score[-delivery] <folder> <digest> <responses.json>')
}
