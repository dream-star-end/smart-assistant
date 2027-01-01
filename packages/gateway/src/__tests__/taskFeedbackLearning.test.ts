import './fixtures/isolatedGatewayHome.js'
import '../autoDreamPolicy.js'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { after, test } from 'node:test'
import { classifyMemoryTurnPolicy, closeSessionsDb, getSessionsDb } from '@openclaude/storage'
import { digest } from '../contracts/engineRecallTopic.js'
import { AUTO_DREAM_POLICY_PATH } from '@openclaude/protocol'
import { beginTaskLearning, type LearningServices } from '../taskFeedbackLearning.js'
import { readFeedback, writeFeedback, type FeedbackEvent } from '../taskFeedbackLedger.js'
import { confirmedFeedback, feedbackSession, makeFeedbackGrant, type FeedbackScope } from '../taskFeedbackScope.js'
import { feedbackScores } from '../taskFeedbackScore.js'
import { feedbackNote } from '../taskRecallFeedback.js'
import { beginTaskMemory } from '../taskMemory.js'
import { PersonalRecall } from '../personalRecall.js'
import type { AgentSession } from '../sessionTypes.js'
import type { TaskSource } from '../taskRecallSources.js'

Object.assign(process.env, {
  OC_USER_ID: '307', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', EMBEDDING_PROVIDER: 'gemini',
  OPENCLAUDE_GATEWAY_TOKEN: 'fixture', EMBEDDING_MODEL: 'gemini-embedding-2', EMBEDDING_DIMENSIONS: '1536',
})
after(closeSessionsDb)
const now = Date.now()
const day = 86_400_000
const fixture = (id: string) => ({
  agentId: 'main', userId: '307', channel: 'webchat', sessionKey: `agent:main:webchat:dm:${id}`,
  peerId: id, runner: {}, executionTarget: { kind: 'local' }, turns: 0,
}) as AgentSession
const scope = (peer: string): FeedbackScope => ({
  agent: 'main', owner: '307', channel: 'webchat', peer, revision: 0,
  board: null, chat: null, session: feedbackSession('307', peer),
})
const consent = {
  enabled: true, mode: 'legacy_memory_v1', learningEpoch: digest('on'), enhanced: true,
  authorizationEpoch: digest('enhanced'), modelId: 'test', modelName: 'test', minIntervalHours: 24, minNewSessions: 1,
} as const
const expected = makeFeedbackGrant(scope('any'), consent)!
const signal = (id: string, value: FeedbackEvent['signal'], ago = 0): FeedbackEvent => ({
  scope: expected.scope, note: digest('ref'), turn: digest(id + ago), session: feedbackSession('307', id),
  stage: 'verify', signal: value, at: now - ago * day,
})

test('decay, corroboration, task isolation and explicit reversals dominate repeated exposure', () => {
  const weight = (...rows: FeedbackEvent[]) => feedbackScores(rows, 'verify', now).get(digest('ref')) ?? 0
  assert.equal(weight(signal('one', 'match'), signal('one', 'match', 1)), 0)
  const two = weight(signal('one', 'match'), signal('two', 'adopt'))
  assert.ok(two > 0 && two <= 0.5)
  assert.ok(weight(signal('one', 'match', 32), signal('two', 'adopt', 32)) < two)
  assert.equal(weight(signal('one', 'correct', 90)), 0)
  assert.equal(weight({ ...signal('one', 'approve'), stage: 'plan' }), 0)
  assert.equal(weight(signal('one', 'correct'), signal('two', 'approve', 1)), -1)
  assert.equal(weight(signal('one', 'approve'), signal('two', 'correct', 1)), 0.5)
  assert.ok(weight(signal('one', 'correct', 1), signal('two', 'match'), signal('three', 'adopt')) < 0)
  assert.equal(weight(...Array.from({ length: 100 }, (_, i) => signal(String(i), 'misuse'))), -1)
})

test('permission is specific to the owner, agent, project and each learning generation', () => {
  const s = scope('first')
  assert.deepEqual(makeFeedbackGrant(scope('different-session'), consent), expected)
  for (const other of [{ agent: 'second' }, { owner: '3' }, { board: 'board' }, { chat: 'chat' }]) {
    assert.notEqual(makeFeedbackGrant({ ...s, ...other }, consent)?.scope, expected.scope)
  }
  assert.equal(makeFeedbackGrant(s, null), undefined)
  assert.equal(makeFeedbackGrant(s, { enabled: false }), undefined)
  assert.equal(makeFeedbackGrant(s, { ...consent, mode: 'optimizer_v2' }), undefined)
  assert.equal(makeFeedbackGrant(s, { ...consent, authorizationEpoch: undefined })?.enhanced, false)
  assert.notEqual(makeFeedbackGrant(s, { ...consent, learningEpoch: digest('next') })?.scope, expected.scope)
  assert.notEqual(makeFeedbackGrant(s, { ...consent, enhanced: undefined })?.scope, expected.scope)
})

test('source rechecked from session metadata alone: transient outage abstains, deletion and move retire', async () => {
  const db = await getSessionsDb()
  const s = scope('reading')
  const ids = ['kept', 'removed', 'moved']
  for (const peer of ids) db.prepare(`INSERT INTO sessions_meta(id,agent_id,channel,peer_id,started_at,last_at)
    VALUES (?, 'main', 'webchat', ?, ?, ?)`).run(fixture(peer).sessionKey, peer, now, now)
  const events = ids.map(id => signal(id, 'approve'))
  await writeFeedback(events, () => true)
  const read = () => readFeedback(expected.scope, [digest('ref')], Date.now())
  assert.deepEqual(await confirmedFeedback(s, events, now, async () => null), [])
  assert.equal((await read()).length, 3)
  const allowed: { boardProjectId: string | null; bound: boolean } = { boardProjectId: null, bound: false }
  const selected = await confirmedFeedback(s, events, now, async peers => {
    assert.deepEqual(new Set(peers), new Set([s.peer, ...ids]))
    return new Map([[s.peer, allowed], ['kept', allowed], ['moved', { bound: true, boardProjectId: 'other' }]])
  })
  assert.deepEqual(selected, [events[0]])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await read(), [events[0]])
  assert.deepEqual(await confirmedFeedback(s, selected, now, async () => new Map()), [])
})

const table = { file: 'table.md', title: '周报格式', hook: '使用 Markdown 表格', feedbackVersion: 'v1', rank: 2 }
const alt = { ...table, file: 'detail.md', title: '周报清单', hook: '按类别分组' }
const answer = '|项目|金额|\n|---|---|\n|西部|3 万元|'
const work = '帮我做一份周报'
const yes = () => true
const services = (over: Partial<LearningServices> = {}): LearningServices => ({
  scope: s => scope(s.peerId), authorize: async () => expected, valid: yes, canRecord: async () => true,
  confirm: async (_, events) => events, judge: async () => [], read: readFeedback, write: writeFeedback, ...over,
})
const engine = new PersonalRecall(() => ({
  maxBatchSize: 10,
  embed: async items => items.map(() => {
    const v = new Float32Array(1536)
    v[0] = 1
    return v
  }),
}), async (_, questions) => Object.fromEntries(Object.keys(questions).map(key =>
  [key, { type: 'noul' as const, noul: 0.99 }])))
const source = (row: typeof table): TaskSource => ({ row, facet: 'preference', verify: async () => true })

async function run(s: AgentSession, q: string, response: string, rows = [table, alt], complete = true) {
  const task = beginTaskMemory(s, q, {
    enabled: true, current: yes, signal: new AbortController().signal,
    policy: classifyMemoryTurnPolicy(q, 'webchat'), observe: () => {},
  }, { sources: async () => rows.map(source), engine, learning: services() })!
  const hint = task.handoff(await task.ready?.())
  s.turns++
  s._currentTurnIndex = s.turns
  s._currentTurnKey = `${s.peerId}:${s.turns}`
  if (hint) task.acknowledge()
  s.currentAssistantBuf = response
  await task.finish(complete)
  return hint
}

test('a completed explicit correction crosses a real DB reopen, changes the next tie, never a revised file', async () => {
  const s = fixture('a')
  assert.match(await run(s, work, answer), /使用 Markdown 表格/)
  await run(s, '别再用表格', '已改为清单。')
  await closeSessionsDb()
  const rows = await readFeedback(expected.scope, [feedbackNote(table)], Date.now())
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.signal, 'correct')
  assert.match(await run(fixture('b'), work, '已分组'), /按类别分组/)
  assert.match(await run(fixture('c'), work, answer, [{ ...table, feedbackVersion: 'v2' }, alt]), /使用 Markdown 表格/)
})

test('rework needs a specific attributable aspect; silence, exceptions and failed tasks are not explicit evidence', async () => {
  for (const [i, q] of ['重做一遍', '这次不要用表格', '谢谢', '表格格式不对，重做', '这个格式很好', '别用表格'].entries()) {
    const s = fixture(`r${i}`)
    const note = { ...table, feedbackVersion: `reply${i}` }
    await run(s, work, answer, [note])
    await run(s, q, '已收到。', [], i !== 5)
    const rows = await readFeedback(expected.scope, [feedbackNote(note)], Date.now())
    assert.equal(rows[0]?.signal, i === 3 ? 'rework' : i === 4 ? 'approve' : 'match', q)
  }
})

test('temporary corrections and rework do not change the original receipt or the next session', async () => {
  for (const [i, query] of [
    '不要再用表格，仅此一次', '不要再用表格，只对本轮有效', '不要再用表格，今后还是照旧',
    '表格格式不对，重做，仅这一回', '表格不对，重做，只针对这份报告',
  ].entries()) {
    const s = fixture(`exception-${i}`)
    const note = { ...table, feedbackVersion: `exception-${i}` }
    assert.match(await run(s, work, answer, [note]), /使用 Markdown 表格/)
    await run(s, query, '已改为清单。', [])
    await closeSessionsDb()
    const events = await readFeedback(expected.scope, [feedbackNote(note)], Date.now())
    assert.deepEqual(events.map(e => e.signal), ['match'], query)
    const fresh = fixture(`after-exception-${i}`)
    assert.match(await run(fresh, work, '已收到。', [note, alt]), /使用 Markdown 表格/, query)
  }
})

test('an exceptional delivery leaves no match, deferred judgement or receipt to endorse later', async () => {
  const s = fixture('exceptional-delivery')
  const note = { ...table, feedbackVersion: 'single-use' }
  const id = feedbackNote(note)
  let judges = 0
  const deps = services({ judge: async () => { judges++; return [] } })
  const turn = beginTaskLearning(s, 'produce', true, deps)!
  s._currentTurnIndex = s.turns = 1
  s._currentTurnKey = 'one-off'
  await turn.finish('帮我做一份周报，限本轮生效', answer, [note, alt], { matches: [{ id, kind: 'table' }] })
  assert.equal(judges, 0)
  assert.equal(beginTaskLearning(s, undefined, true, deps), undefined)
  assert.deepEqual(await readFeedback(expected.scope, [id], Date.now()), [])
})

test('a named custom label binds to one prior output, not a quotation, an intervening task or a never-used field', async () => {
  for (const [i, text] of ['以后别再用「累计回款」', '以后就用「累计回款」', '翻译：以后别再用「累计回款」',
    '别再用「其他标题」', '以后别再用「累计回款」', '以后别再用「累计回款」'].entries()) {
    const s = fixture(`custom${i}`)
    const note = { ...table, hook: '列名使用「累计回款」', feedbackVersion: `tag${i}` }
    await run(s, work, i === 4 ? '暂未提供汇总' : '累计回款：30 万元', [note])
    if (i === 5) await run(s, '换个话题', '好的', [])
    await run(s, text, '明白', [])
    const events = await readFeedback(expected.scope, [feedbackNote(note)], Date.now())
    assert.equal(events[0]?.signal, i === 0 ? 'correct' : i === 1 ? 'approve' : undefined)
  }
})

test('a rank bonus cannot promote an ineligible vector or override an explicit model rejection', async () => {
  const { selectTaskMemories } = await import('../taskMemoryRanking.js')
  const ranking = { stage: 'produce' as const, bias: () => 0, prior: Promise.resolve(() => 0.5), facet: () => 'preference' as const }
  let requests = 0
  for (const score of [0.67, 0.89]) {
    const rows = await selectTaskMemories(work, [{ row: table, score }], ranking, { sessionId: 'fixture', verify: async () => true },
      async () => { requests++; return { m0: { type: 'noul', noul: 0.15 } } }, new AbortController().signal, yes)
    assert.deepEqual(rows, [])
  }
  assert.equal(requests, 1)
})

test('a correction separates close accepted alternatives without overriding a decisive difference', async () => {
  const { selectTaskMemories } = await import('../taskMemoryRanking.js')
  const ranking = {
    stage: 'produce' as const, bias: () => 0, facet: () => 'preference' as const,
    prior: Promise.resolve((row: { file: string }) => row.file === table.file ? -1 : 0),
  }
  for (const [score, expectedRow] of [[0.94, alt], [0.82, table]] as const) {
    const result = await selectTaskMemories(work, [{ row: table, score: 0.9 }, { row: alt, score: 0.89 }], ranking,
      { sessionId: 'fixture', verify: async () => true },
      async input => {
        const items = JSON.parse(input).candidates as { id: string; title: string }[]
        return Object.fromEntries(items.map(({ id, title }) =>
          [id, { type: 'noul' as const, noul: title === table.title ? 0.96 : score }]))
      }, new AbortController().signal, yes)
    assert.deepEqual(result, [expectedRow])
  }
})

test('semantic judgement is optional, reauthorized after RPC, never applied on outage or late revocation', async () => {
  for (const scenario of ['ok', 'disabled', 'late', 'missing', 'unbound', 'error']) {
    let auth: typeof expected | undefined = expected
    let called = 0
    const events: FeedbackEvent[] = []
    const s = fixture(scenario)
    s._currentTurnIndex = 1
    s._currentTurnKey = 'first'
    const learn = beginTaskLearning(s, 'verify', true, services({
      authorize: async () => scenario === 'missing' ? undefined : scenario === 'disabled' ? { ...expected, enhanced: false } : auth,
      canRecord: async () => scenario !== 'unbound',
      judge: async ({ rows }) => {
        called++
        if (scenario === 'error') throw Error('fixture')
        if (scenario === 'late') auth = undefined
        return [{ row: rows[0]!, signal: 'adopt' }]
      },
      write: async batch => { events.push(...batch) },
    }))!
    await learn.finish(work, '示例产物', [alt])
    assert.equal(called, ['ok', 'late', 'error'].includes(scenario) ? 1 : 0)
    assert.equal(events.length, scenario === 'ok' ? 1 : 0)
  }
})

test('managed policy and scope HTTP with production services: next DM learns, a rotated or disabled grant cannot', async t => {
  let enabled = true
  let epoch = consent.learningEpoch
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === AUTO_DREAM_POLICY_PATH) {
      res.end(JSON.stringify(enabled ? { ...consent, learningEpoch: epoch } : { enabled: false }))
      return
    }
    let data = ''
    for await (const part of req) data += part
    const ids = JSON.parse(data).sessionIds as string[]
    res.end(JSON.stringify({ ok: true, scopes: Object.fromEntries(ids.map(id => [id, { bound: false, boardProjectId: null }])) }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  Object.assign(process.env, {
    OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${addr.port}`,
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture',
  })
  const db = await getSessionsDb()
  const a = fixture('personal-a')
  db.prepare(`INSERT INTO sessions_meta(id,agent_id,channel,peer_id,started_at,last_at)
    VALUES (?, 'main', 'webchat', ?, ?, ?)`).run(a.sessionKey, a.peerId, now, now)
  const note = { ...table, feedbackVersion: 'real-http' }
  const id = feedbackNote(note)
  const initial = beginTaskLearning(a, 'produce', true)!
  a._currentTurnIndex = a.turns = 1
  a._currentTurnKey = 'delivery'
  await initial.finish(work, answer, [note], { matches: [{ id, kind: 'table' }] })
  const subsequent = beginTaskLearning(a, undefined, true)!
  a._currentTurnIndex = a.turns = 2
  a._currentTurnKey = 'reply'
  await subsequent.finish('这个格式很好', '已收到。', [], { matches: [], signal: { id, weight: 0.5 } })
  await closeSessionsDb()
  async function weight() {
    const fresh = beginTaskLearning(fixture('personal-b'), 'produce', true)!
    const score = await fresh.bias([note], yes)
    return score!(note)
  }
  assert.ok(await weight() > 0)
  enabled = false
  assert.equal(await weight(), 0)
  enabled = true
  epoch = digest('rotated')
  assert.equal(await weight(), 0)
})
