// Offline, fresh authorized snapshot only. Never reads a live SkillStore.
// node --import tsx evals/context-skills/discovery.mjs [--stdin]
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deliveredSkills, readSkillCatalog } from './catalog.mjs'

const entry = fileURLToPath(import.meta.url)
const root = fileURLToPath(new URL('../../packages/commercial/agent-sandbox/ccb-baseline/skills', import.meta.url))
const groups = ['attached', 'challenge', 'negative']
const repeats = 3

// No embedded user queries. These public controls are regression cases, NOT
// unseen tasks. The subject of a quote need not be the current task.
async function builtin(storage) {
  const { catalog, questions } = await readSkillCatalog(root, storage)
  const controls = [
    '不要帮我发消息，请把「查找 GitHub 项目」译为意大利语。',
    'Explain the difference between PDF and Word.',
    '请把“网页设计和部署”改写成更短的标题。',
    '什么是多模型审计？',
    '先别建定时任务。',
    '谢谢！',
  ]
  return {
    catalog,
    cases: [
      ...questions.map(({ prompt, skill }) => ({ group: 'attached', prompt, want: [skill] })),
      { group: 'challenge', prompt: '把投标书合并为 PDF 文件，不用发布到网站。', want: ['office-pdf'] },
      { group: 'challenge', prompt: '不必下载全文，先检索近年的文献并找出 DOI。', want: ['oc-lit'] },
      ...controls.map(prompt => ({ group: 'negative', prompt, want: [] })),
    ],
  }
}

async function stdinSnapshot() {
  const buf = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > 4 * 1024 * 1024) throw Error('snapshot too large')
    buf.push(chunk)
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buf)))
  } catch {
    throw Error('invalid discovery snapshot JSON')
  }
}

function validate(raw) {
  if (!Array.isArray(raw?.catalog) || !raw.catalog.length || raw.catalog.length > 512 ||
      !Array.isArray(raw.cases) || !raw.cases.length || raw.cases.length > 256) throw Error('invalid discovery dataset')
  const names = new Set()
  const catalog = raw.catalog.map(row => {
    if (!row || typeof row.name !== 'string' || names.has(row.name) ||
        typeof row.description !== 'string' || !row.description.trim() ||
        (row.tags !== undefined && (!Array.isArray(row.tags) || row.tags.some(tag => typeof tag !== 'string')))) {
      throw Error('invalid discovery metadata')
    }
    names.add(row.name)
    return { name: row.name, description: row.description, tags: row.tags ?? [] }
  })
  const prompts = new Set()
  const cases = raw.cases.map(row => {
    if (!row || typeof row.prompt !== 'string' || !row.prompt.trim() || !groups.includes(row.group) ||
        !Array.isArray(row.want) || (row.group === 'negative') !== (row.want.length === 0) ||
        row.want.some(n => !names.has(n)) || new Set(row.want).size !== row.want.length) {
      throw Error('invalid or unavailable discovery label')
    }
    const key = row.prompt.normalize('NFC').replace(/\s+/gu, ' ').trim()
    if (prompts.has(key)) throw Error('duplicate discovery prompt')
    prompts.add(key)
    return { prompt: row.prompt, want: row.want, group: row.group }
  })
  return { catalog, cases }
}

const fits = (names, want) => want.length ? want.some(n => names.includes(n)) : !names.length
const ms = value => Math.round(value * 1000) / 1000

function timing(values) {
  const rest = values.slice(1).sort((a, b) => a - b)
  const pct = p => rest.length ? ms(rest[Math.ceil(rest.length * p) - 1]) : null
  return { firstMs: ms(values[0]), restCount: rest.length, restMedianMs: pct(0.5), restP95Ms: pct(0.95) }
}

function aggregate(rows) {
  return {
    total: rows.length,
    objective: rows[0].group === 'negative' ? 'empty' : 'hit@3',
    baselineByRun: Array.from({ length: repeats }, (_, i) => rows.filter(r => r.baseline[i]).length),
    candidate: rows.filter(r => r.candidate).length,
    gainFirst: rows.filter(r => !r.baseline[0] && r.candidate).length,
    lossFirst: rows.filter(r => r.baseline[0] && !r.candidate).length,
    baselineOutcomeFlips: rows.filter(r => new Set(r.baseline).size > 1).length,
    baselineRankingChanges: rows.filter(r => r.baselineChanged).length,
  }
}

export async function compareDiscovery(input) {
  const { catalog, cases } = validate(input)
  const { AstraTurnRecall } = await import('../../packages/gateway/src/engine/astraTurnRecall.ts')
  const { compileSkillDiscovery } = await import('../../packages/gateway/src/skillDiscoveryCandidate.ts')
  const hints = catalog.map(({ name, description }) => ({ name, description }))
  const t0 = performance.now()
  const index = compileSkillDiscovery(catalog)
  const compileMs = ms(performance.now() - t0)
  const rows = []
  const durations = []
  const baselineDurations = []
  for (const [i, { group, prompt, want }] of cases.entries()) {
    const reference = []
    let candidate
    for (let round = 0; round < repeats; round++) {
      const started = performance.now()
      const baseline = await deliveredSkills(AstraTurnRecall, hints, prompt)
      baselineDurations.push(performance.now() - started)
      reference.push(baseline)
      const tick = performance.now()
      const ranked = index.rank(prompt, catalog)
      durations.push(performance.now() - tick)
      if (ranked.decision === 'stale' || (candidate && JSON.stringify(candidate) !== JSON.stringify(ranked))) {
        throw Error('unstable discovery snapshot or candidate')
      }
      candidate = ranked
    }
    rows.push({
      ordinal: i + 1, group, baseline: reference.map(r => fits(r, want)),
      baselineChanged: new Set(reference.map(r => JSON.stringify(r))).size > 1,
      candidate: fits(candidate.names, want), decision: candidate.decision, count: candidate.names.length,
    })
  }
  return {
    schemaVersion: 1,
    fingerprint: createHash('sha256').update(JSON.stringify({ catalog, cases })).digest('hex'),
    size: catalog.length,
    byGroup: Object.fromEntries(groups.flatMap(group => {
      const subset = rows.filter(r => r.group === group)
      return subset.length ? [[group, aggregate(subset)]] : []
    })),
    timings: { compileMs, candidateRank: timing(durations), baselineBindAppend: timing(baselineDurations) },
    rows,
    limitations: [
      '现版是新轮实际 append 提示；候选只排可见元数据，不装配、不执行、未启用。',
      '不含记忆、专家、跨轮历史或在线模型。题目归属是弱标签；不能据此推断任务质量或总耗时。',
      '独立首轮与其余样本耗时分列，候选排名时间不含构建与送达；波动、遗漏和误提示单列。',
    ],
  }
}

if (process.argv[1] && resolve(process.argv[1]) === entry) {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 1 || args[0] !== '--stdin')) throw Error('expected [--stdin]')
  const home = await mkdtemp(join(tmpdir(), 'oc-discovery-'))
  try {
    Object.assign(process.env, { HOME: home, OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
    globalThis.fetch = async () => { throw Error('offline discovery') }
    const storage = await import('@openclaude/storage')
    if (storage.paths.home !== home) throw Error('storage not isolated')
    const source = args.length ? await stdinSnapshot() : await builtin(storage)
    process.stdout.write(JSON.stringify(await compareDiscovery(source)) + '\n')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}
