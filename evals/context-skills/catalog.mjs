// Offline discovery diagnostic, not an agent-success or release gate.
// node --import tsx evals/context-skills/catalog.mjs [--expect-sha256 DIGEST]
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const entry = fileURLToPath(import.meta.url)
const repo = fileURLToPath(new URL('../../', import.meta.url))
const baseline = join(repo, 'packages/commercial/agent-sandbox/ccb-baseline/skills')
const astra = 'astra_turn_recall'
const sha256 = data => createHash('sha256').update(data).digest('hex')
const utf8 = new TextDecoder('utf-8', { fatal: true })

async function regularFile(file) {
  if (!(await lstat(file)).isFile()) throw Error(`not a regular file: ${file}`)
  return readFile(file)
}

// Root is fixed for the CLI. Exported separately to exercise corrupt synthetic
// directories without touching the baseline or booting any user skill store.
export async function readSkillCatalog(root, { parseFrontmatter, parseSkillEvalsJson }) {
  if (!(await lstat(root)).isDirectory()) throw Error('invalid catalog root')
  const catalog = []
  const skills = []
  const questions = []
  const prompts = new Set()
  for (const name of (await readdir(root)).sort()) {
    const path = join(root, name)
    if (!(await lstat(path)).isDirectory()) throw Error(`invalid skill directory: ${name}`)
    const raw = await regularFile(join(path, 'SKILL.md'))
    const { meta, body } = parseFrontmatter(utf8.decode(raw))
    if (meta.name !== name || typeof meta.description !== 'string' ||
        !meta.description.trim() || !body.trim()) throw Error(`invalid SKILL.md: ${name}`)
    catalog.push({ ...meta, name, path, source: 'platform', layer: 'platform',
      writable: false, agentIds: ['main'] })

    const record = { name, skillSha256: sha256(raw), evalSha256: null, cases: 0 }
    skills.push(record)
    if (!(await readdir(path)).includes('evals')) continue
    const dir = join(path, 'evals')
    if (!(await lstat(dir)).isDirectory()) throw Error(`invalid evals directory: ${name}`)
    const data = await regularFile(join(dir, 'evals.json'))
    const parsed = parseSkillEvalsJson(utf8.decode(data))
    if (!parsed.ok) throw Error(`${name}/evals.json: ${parsed.errors.join('; ')}`)
    record.evalSha256 = sha256(data)
    record.cases = parsed.file.cases.length
    for (const { id, prompt } of parsed.file.cases) {
      const key = prompt.normalize('NFC').replace(/\s+/gu, ' ').trim()
      if (prompts.has(key)) throw Error(`duplicate prompt: ${name}/${id}`)
      prompts.add(key)
      questions.push({ id: `${name}/${id}`, skill: name, prompt })
    }
  }
  if (!catalog.length || !questions.length) throw Error('empty catalog or no evaluation cases')
  return { catalog, skills, questions, fingerprint: sha256(JSON.stringify(skills)) }
}

// Each prompt is a new turn. No memory, no expert directory, no earlier turns.
// Parse only the skill lines actually delivered by append (not the raw scores).
export async function deliveredSkills(AstraTurnRecall, skills, prompt) {
  const recall = new AstraTurnRecall()
  let attemptedRead = false
  const release = await recall.bind(prompt, false, async () => {
    attemptedRead = true
    return null
  })
  try {
    const suffix = recall.append('', { skills, directory: '' })
    if (attemptedRead) throw Error('unexpected memory read')
    if (!suffix) return []
    const lines = suffix.trim().split('\n')
    if (lines[0] !== '<turn-context-recall>' || lines.at(-1) !== '</turn-context-recall>') {
      throw Error('unexpected turn recall envelope')
    }
    const names = lines.slice(2, -1).map(line => {
      const name = line.split(' — ')[0]
      if (!line.endsWith('（用 skill_view 加载）') || !skills.some(s => s.name === name)) {
        throw Error('unexpected turn recall entry')
      }
      return name
    })
    if (!names.length || names.length > 3 || new Set(names).size !== names.length) {
      throw Error('invalid turn recall top3')
    }
    return names
  } finally {
    release?.()
  }
}

async function evaluate(home, expected) {
  const storage = await import('@openclaude/storage')
  if (storage.paths.home !== home) throw Error('storage not isolated')
  const { catalog, questions, skills, fingerprint } = await readSkillCatalog(baseline, storage)
  if (expected !== undefined && expected !== fingerprint) {
    throw Error(`catalog fingerprint mismatch: ${fingerprint}`)
  }
  const { SKILL_SHADOW_ROUTES, runSkillShadowRankers } =
    await import('../../packages/gateway/src/skillRetrievalShadow.ts')
  const { AstraTurnRecall } = await import('../../packages/gateway/src/engine/astraTurnRecall.ts')
  const names = [...SKILL_SHADOW_ROUTES, astra]
  const hints = catalog.map(({ name, description }) => ({ name, description }))
  const cases = []
  for (const { id, skill, prompt } of questions) {
    const ranks = runSkillShadowRankers(catalog, prompt)
    const top3 = Object.fromEntries(SKILL_SHADOW_ROUTES.map(route =>
      [route, ranks[route].slice(0, 3).map(item => item.name)]))
    top3[astra] = await deliveredSkills(AstraTurnRecall, hints, prompt)
    const hits = Object.fromEntries(names.map(route => [route, top3[route].includes(skill)]))
    cases.push({ id, skill, top3, hits, disagreement: new Set(Object.values(hits)).size > 1 })
  }
  const routes = Object.fromEntries(names.map(route => {
    const hitsAt3 = cases.filter(row => row.hits[route]).length
    return [route, { hitsAt3, recallAt3: hitsAt3 / cases.length }]
  }))
  const dataset = {
    catalogSize: skills.length,
    skillsWithEvals: skills.filter(s => s.cases > 0).length,
    cases: cases.length,
  }
  return {
    schemaVersion: 1, fingerprint, dataset, skills, routes, cases,
    limitations: [
      '所属目录仅是单一弱标签；其他技能也可能适用。命中不代表阅读、采用、办成任务或取得净收益。',
      '仅仓内平台技能自带题，无用户历史、专家目录、线上语义搜索或负例覆盖保证。',
      'Astra 为每题独立的真实首轮提示，保留运行时扫描时限；其余四路为本地影子排序。指纹只覆盖 SKILL.md 与评测文件。',
    ],
  }
}

// Imported use runs the same CLI in a separate process: storage caches its HOME
// on import, and the gateway checks a memory revision marker at module load.
export async function buildCatalogReport({ expectedFingerprint } = {}) {
  const args = ['--import', 'tsx', entry]
  if (expectedFingerprint !== undefined) args.push('--expect-sha256', expectedFingerprint)
  const { stdout } = await promisify(execFile)(process.execPath, args, {
    cwd: repo, env: { PATH: process.env.PATH }, maxBuffer: 16 * 1024 * 1024,
  })
  return JSON.parse(stdout)
}

if (process.argv[1] && resolve(process.argv[1]) === entry) {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 2 || args[0] !== '--expect-sha256' || !/^[a-f0-9]{64}$/.test(args[1]))) {
    throw Error('expected --expect-sha256 <64 lowercase hex digits>')
  }
  const home = await mkdtemp(join(tmpdir(), 'oc-skill-catalog-'))
  try {
    Object.assign(process.env, { HOME: home, OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
    globalThis.fetch = async () => { throw Error('offline skill catalog') }
    process.stdout.write(`${JSON.stringify(await evaluate(home, args[1]))}\n`)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}
