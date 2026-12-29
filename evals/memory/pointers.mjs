// Offline by default; --product --approved-gemini only accepts frozen synthetic fixtures.
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { transportCounters, trackRequest } from './pointerTransport.mjs'

const args = process.argv.slice(2)
const product = args.includes('--product')
const approved = args.includes('--approved-gemini')
const review = args.includes('--decisions')
const work = args.includes('--implicit')
const hashes = {
  'natural.json': '43cc9fb38e9f312efe1d89d2a5588c43102219ee22e17ab1804011769081dad6',
  'holdout2.json': 'cdb8cb178da22369fdbd5583103b43e42040182d1a7e9211ab8d1129fdc3e848',
  'workflow.json': 'c3af1ae780836c6f3dacc14bd9de2a51978d184301575ffccdee2fc5526cdf4c',
}
const arms = ['continuous', 'independent']
if (approved || product || review || work || args.includes('--arm')) {
  assert.ok(product && ['--workflow', '--holdout2', '--natural'].filter(x => args.includes(x)).length === 1,
    'select --product and one of --holdout2, --natural or --workflow')
  const options = [...args]
  if (options.includes('--arm')) {
    const [, selected] = options.splice(options.indexOf('--arm'), 2)
    assert.ok(arms.includes(selected), 'invalid arm')
    arms.splice(0, arms.length, selected)
  }
  assert.ok(!work || (args.includes('--workflow') && arms.length === 1 && arms[0] === 'independent'))
  const flags = ['--product', '--holdout2', '--workflow', '--compiled', '--approved-gemini', '--decisions', '--implicit', '--natural']
  assert.ok(options.every(arg => flags.includes(arg)) && options.length === new Set(options).size,
    'unknown or repeated argument')
}
const network = globalThis.fetch
const trace = new AsyncLocalStorage()

const home = await mkdtemp(join(tmpdir(), 'oc-memory-cases-'))
Object.assign(process.env, { HOME: home, OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
globalThis.fetch = async () => { throw Error('offline') }
const gateway = process.argv.includes('--compiled') ? '../../packages/gateway/dist/' : '../../packages/gateway/src/'
try {
  await run()
} finally {
  await rm(home, { recursive: true, force: true })
}

async function run() {
  const { MemoryDir, MEMORY_FILE_RE, paths } = await import('@openclaude/storage')
  assert.equal(paths.home, home)
  const { AstraTurnRecall } = await import(`${gateway}engine/astraTurnRecall.js`)
  const { readTurnRecallIndex } = await import(`${gateway}assistant/contextPort.js`)
  const { contextAuthorities } = await import(`${gateway}contextAuthority.js`)
  const file = args.includes('--natural') ? 'natural.json' : process.argv.includes('--workflow') ? 'workflow.json' :
    process.argv.includes('--holdout2') ? 'holdout2.json' :
    process.argv.includes('--holdout') ? 'holdout.json' : 'chinese.json'
  const bytes = await readFile(new URL(file, import.meta.url))
  if (product) assert.equal(createHash('sha256').update(bytes).digest('hex'), hashes[file])
  const { pairs, near, unrelated } = JSON.parse(bytes)
  if (work) {
    const cases = await readFile(new URL('implicit.json', import.meta.url))
    assert.equal(createHash('sha256').update(cases).digest('hex'),
      '6f7739cbc194cac4f5205c19bc48187664a26dbb2eb89d6271ef157e4e1ef6e8')
    const inputs = JSON.parse(cases)
    assert.equal(inputs.work.length, pairs.length)
    pairs.forEach((p,i) => { p[3] = inputs.work[i] })
    near.splice(0, near.length, ...inputs.controls)
  }
  const agentId = product ? 'main' : 'bench'
  const dir = new MemoryDir(agentId)
  assert.ok([dir.dirPath(), dir.indexPath()].every(path => path.startsWith(`${home}/`)))
  await mkdir(dir.dirPath(), { recursive: true })
  for (const [i, [title, desc]] of pairs.entries()) {
    await writeFile(join(dir.dirPath(), `item-${i}.md`),
      `---\nname: ${title}\ndescription: ${desc}\ntype: feedback\n---\n${desc}`)
  }
  await dir.reconcileIndex()
  if (product) {
    return replay({ file, pairs, near, unrelated, agentId, AstraTurnRecall, contextAuthorities, readTurnRecallIndex })
  }
  const background = process.argv.includes('--background')
  if (process.argv.includes('--warm')) {
    const { handleQmdEmbedLocal } = await import(`${gateway}qmdEmbedLocal.js`)
    const probe = await handleQmdEmbedLocal({method: 'POST', remoteAddress: '127.0.0.1', authorized: true,
      rawBody: JSON.stringify({kind: 'query', texts: ['offline warmup']})})
    assert.equal(probe.status, 200, 'local model required for --warm')
  }
  if (background || process.argv.includes('--warm')) {
    const sessionId = 'bench:prepare'
    const turn = contextAuthorities.beginTurn({ sessionId, agentId: 'bench', chatProjectId: null,
      promptPrivacyFingerprint: 'test', memoryPolicy: { allowed: true, reason: 'explicit_continuity' } })
    try { await readTurnRecallIndex(sessionId, '以前说过的偏好呢？', {}) } finally { turn.end() }
  }
  // Diagnostic pacing is between requests, never inside the delivery window.
  const paced = process.argv.includes('--paced')
  const { findTurnFile } = await import(`${gateway}turnSemantic.js`)
  const cases = { direct: pairs.map(p => p[2]), paraphrase: pairs.map(p => p[3]), near, unrelated, off: pairs.map(p => p[2]) }
  for (const [group, queries] of Object.entries(cases)) {
    for (const [i, query] of queries.entries()) {
      if (paced) await new Promise(resolve => setTimeout(resolve, 200))
      const sessionId = `bench:${group}${i}`
      const allowed = group !== 'off'
      const turn = contextAuthorities.beginTurn({
        sessionId, agentId: 'bench', chatProjectId: null, promptPrivacyFingerprint: 'test',
        memoryPolicy: { allowed, reason: allowed ? 'explicit_continuity' : 'explicit_ignore' },
      })
      const recall = new AstraTurnRecall(MEMORY_FILE_RE)
      let release
      try {
        const start = performance.now()
        const semantic = {}
        let lookupMs
        const lookup = async (...args) => {
          const t = performance.now()
          const hit = await findTurnFile(...args)
          lookupMs = Math.round(performance.now() - t)
          return hit
        }
        release = await recall.bind(query, allowed, () => readTurnRecallIndex(sessionId, query, semantic, lookup),
          { semantic, narrow: true, current: () => true, onProvided: () => {} })
        const prompt = recall.append('', { skills: [], directory: '' })
        const ms = Math.round((performance.now() - start) * 10) / 10
        const ids = [...prompt.matchAll(/\(memory\/item-(\d+)\.md\)/g)].map(m => Number(m[1]))
        const positive = group === 'direct' || group === 'paraphrase'
        const ok = positive ? ids.slice(0, 3).includes(i) : !ids.length
        console.log(JSON.stringify({ group, i, ids, ok, ms, lookupMs, semantic: !!semantic.file }))
        if (!allowed) assert.equal(prompt, '')
      } finally {
        release?.()
        turn.end()
      }
    }
  }
}

// Same rankers as localRecallIndex, with transport, decision and first-prompt
// delivery counted separately. Neither ranker receives a target id or group.
async function replay({ file, pairs, near, unrelated, agentId, AstraTurnRecall, contextAuthorities, readTurnRecallIndex }) {
  const { classifyMemoryTurnPolicy, memoryGeminiProvider, GEMINI_EMBEDDING_2_MODEL, GEMINI_EMBEDDING_BASE_URL } =
    await import('@openclaude/storage')
  const { PERSONAL_MEMORY_RECALL_DISABLED_FILENAME } = await import('@openclaude/storage/paths')
  const { beginMemoryPromptScope } = await import(`${gateway}engine/memoryPromptPolicy.js`)
  const { TurnSemanticIndex, wantsPersonalRecall, implicitMemoryTask } = await import(`${gateway}engine/semanticIndex.js`)
  const { decideMemory, memoryDecisionAvailable } = await import('@openclaude/storage')
  if (review) assert.ok(approved && memoryDecisionAvailable?.(), 'explicit approval and managed Decisions required')
  const { PersonalRecall } = await import(`${gateway}personalRecall.js`)
  const { embedLocalForRecall } = await import(`${gateway}qmdEmbedLocal.js`)
  const policyVersion = wantsPersonalRecall ? 'wantsPersonalRecall' : 'baseline-explicit-only'
  const continuity = wantsPersonalRecall ?? ((_, policy) => policy.reason === 'explicit_continuity')
  const disabled = join(home, PERSONAL_MEMORY_RECALL_DISABLED_FILENAME)

  // The allowlists come from the same bytes that passed the SHA check.
  const queries = new Set([...pairs.flatMap(pair => pair.slice(2, 4)), ...near, ...unrelated])
  const documents = new Set(pairs.map(([title, hook]) => `${title}\n${hook}`))
  let checkedProvider = null
  if (approved) {
    const provider = memoryGeminiProvider()
    assert.ok(provider?.providerId === 'gemini' && provider.modelId === GEMINI_EMBEDDING_2_MODEL &&
      provider.dimensions === 1536 && provider.backendId === 'generativelanguage.googleapis.com',
      'managed Gemini Embedding 2 required')
    const prefix = `${GEMINI_EMBEDDING_BASE_URL}/models/${provider.modelId}:`
    globalThis.fetch = async (url, init) => {
      const record = trace.getStore()
      if (!record || init?.method !== 'POST' || init.redirect !== 'error') throw Error('offline')
      if (review && url === `${GEMINI_EMBEDDING_BASE_URL}/decisions`) {
        const body = JSON.parse(init.body)
        const { task, candidates } = JSON.parse(body.input)
        if (!queries.has(task) || body.model !== 'gemini-decision-2' || !candidates.length ||
            !candidates.every(c => documents.has(`${c.title}\n${c.summary}`))) {
          process.exitCode = 1
          throw Error('not a frozen decision input')
        }
        record.reviews++
      } else if (!(url === `${prefix}embedContent` || url === `${prefix}batchEmbedContents`)) throw Error('offline')
      return trackRequest(record.transport, () => network(url, init))
    }
    checkedProvider = {
      maxBatchSize: provider.maxBatchSize,
      async embed(texts, kind, signal) {
        const allowed = kind === 'query' ? queries : kind === 'document' ? documents : null
        const record = trace.getStore()
        if (!record || !allowed || !texts.every(text => allowed.has(text))) {
          process.exitCode = 1
          throw Error('not a reviewed synthetic input')
        }
        const vectors = await provider.embed(texts, kind, signal)
        record.vectors += vectors.length
        return vectors
      },
    }
  }

  // Identical order in both arms. Only DM id and runner lifetime change.
  const schedule = pairs.flatMap(([, , direct, paraphrase], i) =>
    [['direct', i, direct], ['paraphrase', i, paraphrase]])
  for (const [group, inputs] of Object.entries({ near, unrelated, off: pairs.map(p => p[2]) })) {
    for (const [i, query] of inputs.entries()) schedule.push([group, i, query])
  }
  for (const arm of arms) {
    const runner = new AstraTurnRecall()
    const primary = new PersonalRecall(() => checkedProvider, review ? decideMemory : undefined)
    const index = new TurnSemanticIndex(async (...args) => {
      trace.getStore().localCalls++
      return embedLocalForRecall(...args)
    }, async (...args) => {
      const observed = trace.getStore()
      const match = await primary.rank(...args)
      observed.decision = !match ? 'unavailable' : match.file ? 'hit' : 'abstain'
      observed.file = match?.file
      return match
    })
    const totals = {}
    for (const [ordinal, [group, i, query]] of schedule.entries()) {
      if (group === 'off' && i === 0) await writeFile(disabled, '')
      const single = arm === 'independent'
      const recall = single ? new AstraTurnRecall() : runner
      const sessionId = `agent:${agentId}:webchat:dm:bench-${arm}-${single ? ordinal : 0}`
      const memoryPolicy = classifyMemoryTurnPolicy(query, 'webchat')
      const scope = beginMemoryPromptScope(sessionId, agentId, memoryPolicy.allowed, false)
      const turn = contextAuthorities.beginTurn({
        sessionId, agentId, chatProjectId: null, promptPrivacyFingerprint: 'test', memoryPolicy,
      })
      const controller = new AbortController()
      const semantic = { continuity: continuity(query, memoryPolicy), signal: controller.signal }
      if (review && !semantic.continuity) semantic.implicit = implicitMemoryTask(query, memoryPolicy)
      const current = () => scope.current() && !controller.signal.aborted
      const record = { transport: transportCounters(), vectors: 0, decision: 'none', localCalls: 0, reviews: 0 }
      let release
      try {
        const start = performance.now()
        let lookupMs
        const lookup = (...args) => trace.run(record, async () => {
          const t = performance.now()
          const hit = await index.find(...args)
          lookupMs = Math.round(performance.now() - t)
          return hit
        })
        let supplied = 0
        release = await recall.bind(query, memoryPolicy.allowed && current(),
          () => readTurnRecallIndex(sessionId, query, semantic, lookup),
          { semantic, narrow: false, current, onProvided: count => { supplied = count } })
        const append = () => recall.append('', { skills: [], directory: '' })
        const prompt = append()
        const ms = Math.round((performance.now() - start) * 10) / 10
        const stable = append() === prompt
        const ids = [...prompt.matchAll(/\(memory\/item-(\d+)\.md\)/g)].map(m => Number(m[1]))
        const delivered = !!record.file && ids.some(id => record.file === `item-${id}.md`)
        const positive = group === 'direct' || group === 'paraphrase'
        const ok = positive ? ids.slice(0, 3).includes(i) : !ids.length
        const { requests, responses } = record.transport
        const metrics = {
          ok, blank: positive && !ids.length, wrong: positive && ids.some(id => id !== i),
          unwanted: !positive && !!ids.length, stable, attempts: requests > 0,
          ...(approved ? record.transport : { requests, responses }), vectors: record.vectors, reviews: record.reviews,
          primaryHits: record.decision === 'hit', primaryDelivered: delivered,
          primaryCorrect: delivered && positive && record.file === `item-${i}.md`,
          localAttempts: record.localCalls > 0,
        }
        const sum = totals[group] ??= { n: 0 }
        sum.n++
        for (const [k, v] of Object.entries(metrics)) sum[k] = (sum[k] ?? 0) + Number(v)
        console.log(JSON.stringify({
          arm, group, i, ids, ms, lookupMs, semantic: !!semantic.file, supplied,
          policy: memoryPolicy.reason, continuity: semantic.continuity, policyVersion,
          approved, decision: record.decision, ...metrics,
        }))
        if (!stable || (group === 'off' && (prompt || requests || record.localCalls))) process.exitCode = 1
      } finally {
        // Normal submit disposes the hint before retiring turn resources.
        release?.()
        controller.abort()
        turn.end()
        scope.end()
      }
    }
    await rm(disabled, { force: true })
    console.error(JSON.stringify({ arm, file, sha256: hashes[file], approved, policyVersion, totals }))
    const implicit = work || file === 'natural.json'
    if (approved && (!implicit || review) && !Object.values(totals).some(group => group.vectors > 0)) process.exitCode = 1
    if (implicit && review && !totals.paraphrase.reviews) process.exitCode = 1
  }
}
