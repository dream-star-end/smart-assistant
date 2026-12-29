import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { sha256Hex } from '@openclaude/kernel'
import {
  getSessionsDb, indexTurn, KernelFileLockBusyError, loadAutoDreamQueue, MemoryDir, type MemoryDecision,
  paths, recordAutoDreamSuccessfulSession, settleAutoDreamQueue,
} from '@openclaude/storage'
import { AutoDreamService } from '../autoDream.js'
import { GatewayRuntimeState } from '../gatewayRuntimeState.js'
import { installMemoryControlsPort } from '../memoryTurnObserver.js'
import { rememberMemoryOrigin, verifiedMemoryOrigin } from '../memoryProvenance.js'

GatewayRuntimeState.installFeaturePorts()
installMemoryControlsPort()

const userId = 'c:401'
const enabled = {
  enabled: true, mode: 'legacy_memory_v1', modelId: 'test', modelName: 'test',
  minNewSessions: 1, minIntervalHours: 24, enhanced: true, authorizationEpoch: 'a'.repeat(32),
}
const lesson = '以后每次发新版都要确认实际加载版本'
const note = (file: string, description: string, evidence?: string) => ({
  file, name: description, description, type: 'feedback', body: `${description}。测试正文不外发。`, evidence,
})
const yes = note('delivery.md', '发布后核对实际运行版本', lesson)
const choice = (value: 'keep' | 'discard' | 'uncertain') => ({
  type: 'choice' as const, choice: value, confidence: 1,
  probabilities: { keep: +(value === 'keep'), discard: +(value === 'discard'), uncertain: +(value === 'uncertain') },
})

async function turn(agentId: string, id: number, userText: string) {
  const peerId = `${agentId}-peer-${id}`
  const sessionKey = `${agentId}-session-${id}`
  const db = await getSessionsDb()
  db.prepare('INSERT INTO client_sessions(id,user_id,agent_id,created_at,last_at,updated_at) VALUES(?,?,?,1,1,1)')
    .run(peerId, userId, agentId)
  const assistantText = '助手回复，不能作为用户认可的事实。'
  await indexTurn(sessionKey, 1, userText, assistantText)
  const markerSeq = await recordAutoDreamSuccessfulSession({
    agentId, sessionId: sessionKey, channel: 'webchat', completedAt: Date.now(),
    source: { userId, projectId: null, turnIdx: 1, userHash: sha256Hex(userText), peerId },
  })
  return { agentId, userId, sessionKey, peerId, channel: 'webchat', markerSeq, userText, assistantText }
}

function setup(decideLearning: MemoryDecision, rows = [yes], policy: () => object = () => enabled) {
  let extracts = 0
  let remaining: number | undefined
  const create = () => new AutoDreamService({
    policyClient: { get: async () => policy() } as never,
    runModel: async () => {
      extracts++
      return JSON.stringify({ upserts: rows, deletes: [], summary: '提案摘要' })
    },
    decideLearning,
    runSemanticConsolidator: async opts => { remaining = opts.maxCallsPerRun; return {} as never },
  })
  return { create, extracts: () => extracts, remaining: () => remaining }
}

test('one batch reviews only scoped summaries, discards an exception and stores the grounded transferable lesson', async () => {
  const id = 'dream-decisions'
  const origin = await turn(id, 1, `上次漏掉了验证；${lesson}，私有上下文不发。`)
  const quote = '在说明会投影用亮色'
  const trigger = await turn(id, 2, `${quote}。`)
  const rows = [yes, note('screen.md', '特定场地的试映模式', quote), note('guess.md', '助手臆测')]
  const packets: string[] = []
  const runner = setup(async (input, questions) => {
    packets.push(input, Object.keys(questions).join(','))
    return { item0: choice('keep'), item1: choice('discard'), item2: choice('discard') }
  }, rows)
  await runner.create().maybeSchedule(trigger)
  assert.equal(packets.length, 2)
  assert.equal(packets[1], 'item0,item1,item2')
  assert.match(packets[0]!, /发布后核对实际运行版本/)
  assert.doesNotMatch(packets[0]!, /每次发新版|说明会投影|助手回复|私有上下文|测试正文|\.md|session|peer|c:401/)
  const dir = new MemoryDir(id)
  const row = await dir.read(yes.file)
  assert.ok(row)
  assert.equal((await verifiedMemoryOrigin(userId, id, yes.file, row.content)).sourceSessionId, origin.peerId)
  assert.equal(await dir.read('screen.md'), null)
  assert.equal(await dir.read('guess.md'), null)
  assert.equal(runner.remaining(), 3)
})

test('short (>=4 char) quotes, repeated preferences and unanchored proposals are evaluated instead of silently dropped', async () => {
  const id = 'dream-p01-relaxed'
  await turn(id, 1, '请用中文回答。')
  const latest = await turn(id, 2, '以后都用中文回答，不要用表格。')
  const shortNote = note('lang.md', '默认使用中文回复', '用中文回答')
  const unanchoredKeep = note('style.md', '回答简洁直给')
  const unanchoredDiscard = note('temp.md', '临时草稿偏好')
  const runner = setup(async () => ({
    item0: choice('keep'),
    item1: choice('uncertain'),
    item2: choice('discard'),
  }), [shortNote, unanchoredKeep, unanchoredDiscard])
  await runner.create().maybeSchedule(latest)
  const dir = new MemoryDir(id)
  const savedShort = await dir.read('lang.md')
  assert.ok(savedShort)
  assert.equal((await verifiedMemoryOrigin(userId, id, 'lang.md', savedShort.content)).sourceSessionId, latest.peerId)
  assert.ok(await dir.read('style.md'))
  assert.equal(await dir.read('temp.md'), null)
})

for (const [label, text] of [
  ['declined', '我平时睡前阅读用竖排，但这个喜好请不要存。'],
  ['trial', '先试行三期，周报用法语撰写，之后再决定。'],
  ['withdrawn', '我撤回刚才说的周报改成英语的要求。'],
  ['private', '我平时读诗喜欢竖排，但这个偏好不想留到下次。'],
  ['refusal', '以后每次发新版都要确认实际加载版本。这条不要保存。'],
  ['global', '这次对话里的所有内容都不要存。另外，以后每次发新版都要确认实际加载版本。'],
] as const) {
  test(`user control beats a positive decision: ${label}`, async () => {
    const id = `dream-local-${label}`
    let asked = false
    const runner = setup(async () => { asked = true; return { item0: choice('keep') } },
      [note('test.md', '通用约定', text.includes(lesson) ? lesson : text.slice(0, 10))])
    await runner.create().maybeSchedule(await turn(id, 1, text))
    assert.equal(asked, false)
    assert.equal(await new MemoryDir(id).read('test.md'), null)
  })
}

test('a trial and an unrelated permanent rule in one turn keep their own scopes', async () => {
  const id = 'dream-separate-topics'
  const trial = '周报统一用法语'
  const trigger = await turn(id, 1, `先试行三期，${trial}。另外，${lesson}。`)
  const packets: string[] = []
  const runner = setup(async input => {
    packets.push(input)
    return { item0: choice('keep') }
  }, [note('trial.md', '周报语言固定为法语', trial), yes])
  await runner.create().maybeSchedule(trigger)
  assert.equal(packets.length, 1)
  assert.doesNotMatch(packets[0]!, /周报|试行|法语/)
  assert.ok(await new MemoryDir(id).read(yes.file))
  assert.equal(await new MemoryDir(id).read('trial.md'), null)
})

test('a weak discard vote cannot erase a grounded permanent correction', async () => {
  const id = 'dream-weak-decision'
  const runner = setup(async () => ({
    item0: { ...choice('discard'), confidence: 0.44, probabilities: { discard: 0.44, keep: 0.43, uncertain: 0.13 } },
  }))
  await runner.create().maybeSchedule(await turn(id, 1, lesson))
  assert.ok(await new MemoryDir(id).read(yes.file))
  assert.equal(runner.remaining(), 3)
})

test('a lost decision connection retains the original eligible proposal; no second call at commit replay', async () => {
  const id = 'dream-replay-decision'
  const trigger = await turn(id, 1, lesson)
  let calls = 0
  const runner = setup(async () => { calls++; return null })
  const apply = MemoryDir.prototype.applyAutoAdds
  try {
    MemoryDir.prototype.applyAutoAdds = async () => { throw new KernelFileLockBusyError() }
    await runner.create().maybeSchedule(trigger)
  } finally {
    MemoryDir.prototype.applyAutoAdds = apply
  }
  const saved = await readFile(paths.agentAutoDreamState(id), 'utf8')
  assert.equal(saved.includes(lesson), false)
  assert.ok(JSON.parse(saved).prepared)
  await runner.create().maybeSchedule(trigger)
  assert.equal(calls, 1)
  assert.equal(runner.extracts(), 1)
  assert.equal(runner.remaining(), 3)
  assert.ok(await new MemoryDir(id).read(yes.file))
})

for (const kind of ['consent', 'source']) {
  test(`reject an in-flight decision after loss of ${kind}`, async () => {
    const id = `dream-late-${kind}`
    const trigger = await turn(id, 1, lesson)
    let revoked = false
    const runner = setup(async () => {
      if (kind === 'source') {
        const db = await getSessionsDb()
        db.prepare("DELETE FROM sessions_fts WHERE session_id=? AND role='user'").run(trigger.sessionKey)
      } else revoked = true
      return { item0: choice('keep') }
    }, [yes], () => revoked ? { ...enabled, authorizationEpoch: 'b'.repeat(32) } : enabled)
    const service = runner.create()
    await service.maybeSchedule(trigger)
    assert.equal((await service.getPublicStatus(id)).status, 'failed')
    assert.equal(await new MemoryDir(id).read(yes.file), null)
  })
}

test('ordinary mode never invokes the additional service', async () => {
  const id = 'dream-basic-privacy'
  let calls = 0
  const runner = setup(async () => { calls++; return null }, [yes],
    () => ({ ...enabled, enhanced: undefined }))
  await runner.create().maybeSchedule(await turn(id, 1, lesson))
  assert.equal(calls, 0)
  assert.ok(await new MemoryDir(id).read(yes.file))
})

test('an instruction not to save intermediate artifacts is not a refusal of learning', async () => {
  const id = 'dream-file-instruction'
  const quote = '以后每次交付不要保存中间文件'
  const runner = setup(async () => ({ item0: choice('uncertain') }),
    [note('release.md', '成品交付后不保留工作文件', quote)])
  await runner.create().maybeSchedule(await turn(id, 1, quote))
  assert.ok(await new MemoryDir(id).read('release.md'))
})

for (const [old, next, replaced] of [
  ['两分钟', '120秒', false],
  ['1小时', '六十分钟', false],
  ['90秒', '150秒', true],
] as const) {
  test(`equivalent units do not justify archiving: ${old} → ${next}`, async () => {
    const agentId = `duration-${old === '两分钟' ? 'minutes' : old === '1小时' ? 'hour' : 'changed'}`
    const dir = new MemoryDir(agentId)
    const creates = [old, next].map((v, i) => ({
      file: `limit-${i}.md`,
      content: `---\nname: 视频上限\ndescription: 视频上限\ntype: feedback\n---\n视频上限：${v}。`,
    }))
    await turn(agentId, 1, `视频上限：${old}`)
    await turn(agentId, 2, `视频上限：${next}`)
    assert.ok((await dir.applyAutoAdds({ creates })).ok)
    const scope = { agentId, userId, afterSeq: 0, limit: 10 }
    const { sources } = await loadAutoDreamQueue(scope)
    for (const [i, src] of sources.entries()) {
      const file = creates[i]!.file
      await rememberMemoryOrigin(userId, agentId, file, (await dir.read(file))!.content, src)
    }
    await settleAutoDreamQueue({ ...scope, reviewed: sources.map(src =>
      ({ seq: src.seq, offset: 0, end: src.readTurn()!.user.length, done: true })) })
    const service = new AutoDreamService({
      policyClient: { get: async () => enabled } as never,
      runModel: async () => JSON.stringify({ upserts: [], deletes: [], summary: '' }),
    })
    await service.maybeSchedule(await turn(agentId, 3, `以后视频上限从${old}改为${next}。`))
    assert.equal(await dir.read(creates[0]!.file) === null, replaced)
    assert.ok(await dir.read(creates[1]!.file))
  })
}
