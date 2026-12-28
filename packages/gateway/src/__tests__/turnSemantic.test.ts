import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'oc-semantic-turn-'))
process.env.OPENCLAUDE_HOME = home
after(() => rm(home, { recursive: true, force: true }))
const { selectTurnFile, TurnSemanticIndex } = await import('../turnSemantic.js')
const { AstraTurnRecall } = await import('../engine/astraTurnRecall.js')
const { contextAuthorities } = await import('../contextAuthority.js')
const { readTurnRecallIndex } = await import('../assistant/contextPort.js')
const query = '替我准备一份给领导的总结，照旧。'
const candidates = [
  { file: 'work.md', title: '周报', hook: '先写结论，再写风险', rank: 0 },
  { file: 'meeting.md', title: '开会', hook: '讨论事项', rank: 0 },
]

test('vector proximity alone never overrides identifiers, intent, ties or unrelated requests', () => {
  const scores = [0.91, 0.82]
  assert.equal(selectTurnFile(query, candidates, scores), 'work.md')
  for (const text of ['开会怎么投屏？', '照旧修改 DEV-402', '请按老样子调到 3.2 版'])
    assert.equal(selectTurnFile(text, candidates, scores), undefined)
  for (const values of [[0.61, 0.56], [0.93, 0.93], [Number.NaN, 0.8]])
    assert.equal(selectTurnFile(query, candidates, values), undefined)
})

test('only normalized current row hashes participate, a model change invalidates the batch', async () => {
  let model = 'a'
  let calls = 0
  const index = new TurnSemanticIndex(async (kind, texts) => {
    if (kind === 'document') calls++
    return { modelId: model, vectors: texts.map((text, i) => kind === 'query' || i === 0 ? [1, 0] : [0, 1]) }
  })
  const match = () => index.find('one', query, candidates)
  assert.equal(await match(), 'work.md')
  assert.equal(await match(), 'work.md')
  assert.equal(calls, 1)
  model = 'b'
  assert.equal(await match(), undefined)
  assert.equal(await match(), 'work.md')
  assert.equal(calls, 2)
  await index.find('two', query, candidates)
  await index.find('two', query, [{ ...candidates[0]!, hook: '改了' }, candidates[1]!])
  assert.equal(calls, 4)
})

test('semantic candidate passes through the same owner, expiry, delivery and retry checks', async () => {
  const base = join(home, 'agents/main')
  await mkdir(join(base, 'memory'), { recursive: true })
  await writeFile(join(base, 'MEMORY.md'), '- [周报](memory/work.md) — 先写结论，再写风险')
  const state = new AstraTurnRecall()
  const turn = contextAuthorities.beginTurn({
    sessionId: 's', agentId: 'main', chatProjectId: null, promptPrivacyFingerprint: 'test',
    memoryPolicy: { allowed: true, reason: 'explicit_continuity' },
  })
  let active = true
  let count = 0
  const catalog = { skills: [], directory: '' }
  try {
    for (const expiry of ['2020-01-01', '2099-12-31']) {
      await writeFile(join(base, 'memory/work.md'), `---\nexpires: ${expiry}\n---\nprivate body`)
      const semantic = {}
      const close = await state.bind(query, true,
        () => readTurnRecallIndex('s', query, semantic, async () => 'work.md'),
        { current: () => active, narrow: true, semantic, onProvided: n => { count = n } })
      const prompt = state.append('', catalog)
      if (expiry.startsWith('2020')) assert.equal(prompt, '')
      else {
        assert.match(prompt, /memory\/work.md/)
        assert.doesNotMatch(prompt, /private body/)
        assert.equal(count, 1)
        active = false
        assert.equal(state.append('', catalog), '')
        assert.equal(count, 0)
      }
      close?.()
    }
  } finally { turn.end() }
  assert.equal(await readTurnRecallIndex('s', query, {}, async () => 'work.md'), null)
})

test('a distinctive term plus explicit reuse works before the local pipeline is warm', async () => {
  let calls = 0
  const index = new TurnSemanticIndex(async () => { calls++; return undefined })
  const rows = [
    {file:'a.md',title:'海报边距',hook:'底部留白',rank:2},
    {file:'b.md',title:'宣传片',hook:'字幕居中',rank:0},
  ]
  assert.equal(await index.find('scope','这份海报按老规矩排一下', rows), 'a.md')
  assert.equal(calls, 0)
  assert.equal(await index.find('scope','海报最常见的尺寸是什么？',rows), undefined)
  assert.equal(await index.find('scope','按惯例排海报', [...rows,{...rows[0]!,file:'c.md'}]), undefined)
  assert.equal(await index.find('scope','照旧处理 DOC-301 的海报',rows),undefined)
})

test('stale turns do not send their query after delayed index preparation', async () => {
  let current = true
  const calls: string[] = []
  const index = new TurnSemanticIndex(async (kind, texts) => {
    calls.push(kind)
    current = false
    return {modelId:'offline',vectors:texts.map(() => [1,0])}
  })
  assert.equal(await index.find('one', query, candidates, () => current), undefined)
  assert.deepEqual(calls, ['document'])
})

test('an interrupted multi-page warmup resumes at the next authorized page, not page one', async () => {
  const papers = Array.from({ length: 50 }, (_, i) => ({ file: `s-${i}.md`, title: `doc${i}`, hook: '', rank: 0 }))
  const calls: string[] = []
  let active = true
  const index = new TurnSemanticIndex(async (kind, texts) => {
    calls.push(kind === 'document' ? texts[0]!.trim() : 'query')
    if (kind === 'document') active = false
    return { modelId: 'm', vectors: texts.map(t => kind === 'query' || t.startsWith('doc49\n') ? [1, 0] : [0, 1]) }
  })
  for (let i = 0; i < 3; i++) {
    active = true
    assert.equal(await index.find('agent:1', query, papers, () => active), undefined)
  }
  assert.deepEqual(calls, ['doc0', 'doc24', 'doc48'])
  assert.equal(await index.find('agent:1', query, papers, () => false), undefined)
  assert.equal(await index.find('agent:1', query, papers), 's-49.md')
  assert.deepEqual(calls, ['doc0', 'doc24', 'doc48', 'query'])
})

test('only identical document batches survive an edit, never a scope or model change', async () => {
  const papers = Array.from({ length: 35 }, (_, i) => ({ file: `s-${i}.md`, title: `doc${i}`, hook: '', rank: 0 }))
  const calls: number[] = []
  let modelId = 'm'
  const index = new TurnSemanticIndex(async (kind, texts) => {
    if (kind === 'document') calls.push(texts.length)
    return { modelId, vectors: texts.map(t => kind === 'query' || t.startsWith('doc1\n') ? [1, 0] : [0, 1]) }
  })
  assert.equal(await index.find('one', query, papers), 's-1.md')
  papers[32]!.hook = 'edited'
  assert.equal(await index.find('one', query, papers), 's-1.md')
  assert.deepEqual(calls, [24, 11, 11])
  assert.equal(await index.find('two', query, papers), 's-1.md')
  assert.deepEqual(calls, [24, 11, 11, 24, 11])
  modelId = 'other'
  papers[30]!.title = 'different'
  assert.equal(await index.find('two', query, papers), undefined)
  assert.equal(await index.find('two', query, papers), 's-1.md')
  assert.deepEqual(calls.slice(-3), [11, 24, 11])
})

test('a busy embedder does not flush a warm index or enqueue another document scan', async () => {
  const calls: string[] = []
  let busy = true
  const index = new TurnSemanticIndex(async (kind, texts) => {
    calls.push(kind)
    if (kind === 'query' && busy) return
    return { modelId: 'm', vectors: texts.map((_, i) => i === 0 ? [1, 0] : [0, 1]) }
  })
  assert.equal(await index.find('scope', query, candidates), undefined)
  busy = false
  assert.equal(await index.find('scope', query, candidates), 'work.md')
  assert.deepEqual(calls, ['document', 'query', 'query'])
})

test('concurrent identical lookups share only in-flight work, with separate revocation and no stale result cache', async () => {
  let resume!: () => void
  const ready = new Promise<void>(resolve => { resume = resolve })
  const calls: string[] = []
  let allowed = true
  const index = new TurnSemanticIndex(async (kind, texts) => {
    calls.push(kind)
    if (kind === 'query') await ready
    return {modelId:'m', vectors:texts.map((_, i) => i === 0 ? [1, 0] : [0, 1])}
  })
  const first = index.find('owner', query, candidates, () => allowed)
  await new Promise(resolve => setImmediate(resolve))
  const peer = index.find('owner', query, candidates)
  assert.equal(await index.find('other', query, candidates), undefined)
  assert.equal(await index.find('owner', `${query}呀`, candidates), undefined)
  const changed = candidates.map(row => ({ ...row, hook: 'changed' }))
  assert.equal(await index.find('owner', query, changed), undefined)
  allowed = false
  resume()
  assert.equal(await first, undefined)
  assert.equal(await peer, 'work.md')
  assert.deepEqual(calls, ['document', 'query'])
  assert.equal(await index.find('owner', query, candidates), 'work.md')
  assert.deepEqual(calls, ['document', 'query', 'query'])
})
