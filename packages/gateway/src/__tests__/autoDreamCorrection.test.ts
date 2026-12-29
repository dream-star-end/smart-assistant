import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFile } from 'node:fs/promises'
import { sha256Hex } from '@openclaude/kernel'
import {
  archiveCorrectedAutoNote, getSessionsDb, indexTurn, listArchivedMemories, loadAutoDreamQueue, MemoryDir, paths,
  recordAutoDreamSuccessfulSession, restoreArchivedMemories, settleAutoDreamQueue,
} from '@openclaude/storage'
import { AutoDreamService } from '../autoDream.js'
import { GatewayRuntimeState } from '../gatewayRuntimeState.js'
import { installMemoryControlsPort } from '../memoryTurnObserver.js'
import { rememberMemoryOrigin, verifiedMemoryOrigin } from '../memoryProvenance.js'

GatewayRuntimeState.installFeaturePorts()
installMemoryControlsPort()

const userId = 'c:401'
const policy = {
  enabled: true, mode: 'legacy_memory_v1', modelId: 'test', modelName: 'test',
  minNewSessions: 1, minIntervalHours: 24, enhanced: true, authorizationEpoch: 'a'.repeat(32),
}
const correction = '以后周报格式从表格改为纯文本。'
const note = (value: string) =>
  `---\nname: 周报格式\ndescription: 周报格式\ntype: feedback\n---\n周报格式：${value}。`

async function turn(agentId: string, id: number, userText: string) {
  const peerId = `${agentId}-peer-${id}`
  const sessionKey = `${agentId}-session-${id}`
  const db = await getSessionsDb()
  db.prepare('INSERT INTO client_sessions(id,user_id,agent_id,created_at,last_at,updated_at) VALUES(?,?,?,1,1,1)')
    .run(peerId, userId, agentId)
  const assistantText = correction
  await indexTurn(sessionKey, 1, userText, assistantText)
  const markerSeq = await recordAutoDreamSuccessfulSession({
    agentId, sessionId: sessionKey, channel: 'webchat', completedAt: Date.now(),
    source: { userId, projectId: null, turnIdx: 1, userHash: sha256Hex(userText), peerId },
  })
  return { agentId, userId, sessionKey, peerId, channel: 'webchat', markerSeq, userText, assistantText }
}

async function setup(agentId: string, values = ['表格', '纯文本']) {
  const dir = new MemoryDir(agentId)
  const creates = values.map((value, i) => ({ file: `format-${i}.md`, content: note(value) }))
  for (const [i, value] of values.entries()) await turn(agentId, i, `周报格式：${value}`)
  assert.ok((await dir.applyAutoAdds({ creates })).ok)
  const scope = { agentId, userId, afterSeq: 0, limit: 10 }
  const { sources } = await loadAutoDreamQueue(scope)
  assert.equal(sources.length, creates.length)
  const contents: string[] = []
  for (const [i, source] of sources.entries()) {
    const file = creates[i]!.file
    const raw = (await dir.read(file))!.content
    await rememberMemoryOrigin(userId, agentId, file, raw, source)
    assert.ok((await verifiedMemoryOrigin(userId, agentId, file, raw)).sourceSessionVerified)
    contents.push(raw)
  }
  await settleAutoDreamQueue({ ...scope, reviewed: sources.map(s =>
    ({ seq: s.seq, offset: 0, end: s.readTurn()!.user.length, done: true })) })
  return { dir, contents, root: paths.agentDir(agentId) }
}

async function run(
  agentId: string, text = correction, overrides = {},
  beforeL2?: () => Promise<void>, readGrant?: () => object, semanticReply = '{}',
) {
  let modelCalls = 0
  const logs: string[] = []
  const policyCopy = { ...policy, ...overrides }
  const runner = new AutoDreamService({
    policyClient: { get: async () => readGrant?.() ?? policyCopy } as never,
    runModel: async () => JSON.stringify({ upserts: [], deletes: [], summary: '' }),
    runSemanticModel: async () => { modelCalls++; return semanticReply },
    notifyResult: async () => { await beforeL2?.() },
    log: (ev, fields) => logs.push(JSON.stringify({ ev, fields })),
  })
  await runner.maybeSchedule(await turn(agentId, 9, text))
  assert.ok(!logs.join('').includes(correction))
  return { logs, modelCalls }
}

test('only an explicit persistent correction of two existing, proven notes archives the old value; undo is byte-exact', async () => {
  const agent = 'correction-valid'
  const { dir, contents, root } = await setup(agent)
  const { logs, modelCalls } = await run(agent)
  const entries = await listArchivedMemories(root)
  assert.deepEqual(entries.map(e => e.file), ['format-0.md'], logs.join('\n'))
  assert.equal(modelCalls, 0)
  assert.equal(await dir.read('format-0.md'), null)
  assert.equal((await dir.read('format-1.md'))?.content, contents[1])
  assert.equal((await restoreArchivedMemories(root, { id: entries[0]!.id })).restored.length, 1)
  assert.equal((await dir.read('format-0.md'))?.content, contents[0])
  assert.equal((await dir.read('format-1.md'))?.content, contents[1])
})

const negativeCases: Array<[string, string, object?, string[]?]> = [
  ['temporary', '仅限这次，周报格式从表格改为纯文本。'],
  ['ambiguous', '以后周报格式从表格改为纯文本或表格。'],
  ['question', '以后周报格式从表格改为纯文本？'],
  ['assistant-only', '请比较两种周报格式。'],
  ['ordinary', correction, { enhanced: undefined }],
  ['no-grant', correction, { authorizationEpoch: undefined }],
  ['disabled', correction, { enabled: false }],
  ['missing-target', correction, {}, ['表格']],
]
for (const [label, text, overrides, values] of negativeCases) {
  test(`no correction: ${label}`, async () => {
    const agent = `correction-${label}`
    const { root, dir, contents } = await setup(agent, values)
    const { modelCalls } = await run(agent, text, overrides)
    assert.deepEqual(await listArchivedMemories(root), [])
    for (const [i, content] of contents.entries()) assert.equal((await dir.read(`format-${i}.md`))?.content, content)
    if (label !== 'assistant-only') assert.equal(modelCalls, 0)
  })
}

test('natural phrasing and multi-note topic still archive the explicitly superseded auto note', async () => {
  const agent = 'correction-natural'
  const { root, dir } = await setup(agent, ['表格', '纯文本', '纯文本'])
  await run(agent, '以后把周报格式改成纯文本，不要表格了。')
  const entries = await listArchivedMemories(root)
  assert.deepEqual(entries.map(e => e.file), ['format-0.md'])
  assert.equal(await dir.read('format-0.md'), null)
  assert.ok(await dir.read('format-1.md'))
})

test('multiple user instructions on the same subject do not silently resolve by queue order', async () => {
  const agent = 'correction-conflict'
  const { root } = await setup(agent)
  await turn(agent, 8, '以后周报格式从纯文本改成表格。')
  assert.equal((await run(agent)).modelCalls, 0)
  assert.deepEqual(await listArchivedMemories(root), [])
})

test('a manual note, even with matching title and text, is not eligible', async () => {
  const agent = 'correction-manual'
  const { root, dir } = await setup(agent, ['表格'])
  assert.ok((await dir.write('hand.md', note('纯文本'))).ok)
  assert.equal((await run(agent)).modelCalls, 0)
  assert.deepEqual(await listArchivedMemories(root), [])
  assert.equal((await dir.read('hand.md'))?.content, note('纯文本'))
})

test('a source removed after extraction blocks the edit even after its queue receipt settled', async () => {
  const agent = 'correction-source'
  const { root } = await setup(agent)
  const db = await getSessionsDb()
  const { modelCalls } = await run(agent, correction, {}, async () => {
    db.prepare("DELETE FROM sessions_fts WHERE session_id=? AND role='user'").run(`${agent}-session-9`)
  })
  assert.equal(modelCalls, 0)
  assert.deepEqual(await listArchivedMemories(root), [])
})

test('authorization withdrawn and re-granted after L2 starts still fails closed inside the archive lock', async () => {
  const agent = 'correction-revoked'
  const { root, dir, contents } = await setup(agent)
  let settled = false
  let reads = 0
  const { modelCalls } = await run(agent, correction, {}, async () => { settled = true }, () => {
    if (settled && ++reads > 1) return { ...policy, authorizationEpoch: 'b'.repeat(32) }
    return policy
  })
  assert.ok(reads >= 2)
  assert.equal(modelCalls, 0)
  assert.deepEqual(await listArchivedMemories(root), [])
  assert.equal((await dir.read('format-0.md'))?.content, contents[0])
})

test('the L2 emergency switch takes precedence over the explicit preference', async () => {
  const agent = 'correction-bypass'
  const { root } = await setup(agent)
  const prev = process.env.OC_AUTO_SEMANTIC_CONSOLIDATE
  try {
    process.env.OC_AUTO_SEMANTIC_CONSOLIDATE = 'off'
    assert.equal((await run(agent)).modelCalls, 0)
    assert.deepEqual(await listArchivedMemories(root), [])
  } finally {
    if (prev == null) Reflect.deleteProperty(process.env, 'OC_AUTO_SEMANTIC_CONSOLIDATE')
    else process.env.OC_AUTO_SEMANTIC_CONSOLIDATE = prev
  }
})

for (const mode of ['withdrawn', 'owner-changed', 'paused', 'edited']) {
  test(`recheck both originals after extraction: ${mode}`, async () => {
    const agent = `correction-${mode}`
    const { root, dir, contents } = await setup(agent)
    const db = await getSessionsDb()
    let changed = false
    const { modelCalls } = await run(agent, correction, {}, async () => {
      if (mode === 'withdrawn') {
        db.prepare("DELETE FROM sessions_fts WHERE session_id=? AND role='user'").run(`${agent}-session-1`)
      } else if (mode === 'owner-changed') {
        db.prepare('UPDATE client_sessions SET user_id = ? WHERE id = ?').run('c:402', `${agent}-peer-9`)
      } else if (mode === 'paused') {
        const version = (await dir.read('format-1.md'))!.version
        assert.ok((await dir.changeState('format-1.md', 'pause', version)).ok)
      } else {
        assert.ok((await dir.write('format-1.md', `${contents[1]!}\n手工补充`)).ok)
      }
      changed = true
    })
    assert.ok(changed)
    assert.equal(modelCalls, 0)
    assert.deepEqual(await listArchivedMemories(root), [])
    assert.equal((await dir.read('format-0.md'))?.content, contents[0])
  })
}

test('locked compare-and-swap checks the retained note too, before checking evidence', async () => {
  const { dir, root, contents } = await setup('correction-retained-cas')
  assert.ok((await dir.write('format-1.md', `${contents[1]!}\n手工补充`)).ok)
  let checked = false
  const archived = await archiveCorrectedAutoNote({
    agentDir: root, batchId: 'correction-cas', topic: '周报格式',
    previous: { file: 'format-0.md', sha256: sha256Hex(contents[0]!) },
    current: { file: 'format-1.md', sha256: sha256Hex(contents[1]!) },
    verifyEvidenceAndConsent: async () => { checked = true; return true },
  })
  assert.equal(checked, false)
  assert.equal(archived, undefined)
  assert.deepEqual(await listArchivedMemories(root), [])
  assert.equal((await dir.read('format-0.md'))?.content, contents[0])
})

test('a different L2 cluster cannot reuse the just-archived file name as a merge target', async () => {
  const agent = 'correction-target-collision'
  const { root, dir } = await setup(agent)
  const sources = ['chart-a', 'chart-b']
  for (const slug of sources) {
    assert.ok((await dir.write(`${slug}.md`, note('折线图').replaceAll('周报格式', '趋势图'))).ok)
  }
  const reply = JSON.stringify({ merge_groups: [{
    sourceSlugs: sources, targetSlug: 'format-0', mergedTitle: '图表', mergedContent: '折线图',
    mergedDescription: '趋势图', mergedType: 'feedback', reason: '同类合并',
  }], archive_superseded: [] })
  const { modelCalls } = await run(agent, correction, {}, undefined, undefined, reply)
  assert.equal(modelCalls, 1)
  assert.deepEqual((await listArchivedMemories(root)).map(e => e.file), ['format-0.md'])
  assert.equal(await dir.read('format-0.md'), null)
  for (const slug of sources) assert.ok(await dir.read(`${slug}.md`))
})

for (const change of ['transcript', 'file']) {
  test(`withdrawal or external edit while the final consent request is in flight: ${change}`, async () => {
    const agent = `correction-flight-${change}`
    const { root, dir, contents } = await setup(agent)
    const db = await getSessionsDb()
    let settled = false
    let reads = 0
    let altered = false
    const edited = `${contents[0]!}\n手工补充`
    await run(agent, correction, {}, async () => { settled = true }, async () => {
      if (settled && ++reads === 2) {
        if (change === 'transcript') {
          db.prepare("DELETE FROM sessions_fts WHERE session_id=? AND role='user'").run(`${agent}-session-9`)
        } else {
          // An external editor need not participate in the in-process write barrier.
          await writeFile(paths.agentMemoryFile(agent, 'format-0.md'), edited)
        }
        altered = true
      }
      return policy
    })
    assert.ok(altered)
    assert.deepEqual(await listArchivedMemories(root), [])
    assert.equal((await dir.read('format-0.md'))?.content, change === 'file' ? edited : contents[0])
  })
}

test('P2: correction works with >8 queued backlog and case-insensitive topic match', async () => {
  const agent = 'correction-backlog-case'
  const dir = new MemoryDir(agent)
  const makeNote = (name: string, val: string) =>
    `---\nname: ${name}\ndescription: ${name}\ntype: feedback\n---\n${name}: ${val}`
  const creates = [
    { file: 'api-0.md', content: makeNote('APIStyle', 'REST') },
    { file: 'api-1.md', content: makeNote('APIStyle', 'GraphQL') },
  ]
  await turn(agent, 1, 'APIStyle: REST')
  await turn(agent, 2, 'APIStyle: GraphQL')
  assert.ok((await dir.applyAutoAdds({ creates })).ok)
  const scope = { agentId: agent, userId, afterSeq: 0, limit: 10 }
  const { sources } = await loadAutoDreamQueue(scope)
  for (const [i, source] of sources.entries()) {
    const file = creates[i]!.file
    const raw = (await dir.read(file))!.content
    await rememberMemoryOrigin(userId, agent, file, raw, source)
  }
  await settleAutoDreamQueue({
    ...scope,
    reviewed: sources.map(s => ({ seq: s.seq, offset: 0, end: s.readTurn()!.user.length, done: true })),
  })
  // Queue a case-insensitive correction first, followed by 9 newer unrelated sessions (>8 backlog)
  await turn(agent, 10, '以后把apistyle从REST改为GraphQL。')
  let latestTrigger = await turn(agent, 11, '普通讨论 1')
  for (let i = 12; i <= 19; i++) latestTrigger = await turn(agent, i, `普通讨论 ${i}`)
  const runner = new AutoDreamService({
    policyClient: { get: async () => policy } as never,
    runModel: async () => JSON.stringify({ upserts: [], deletes: [], summary: '' }),
    runSemanticModel: async () => '{}',
  })
  await runner.maybeSchedule(latestTrigger)
  const entries = await listArchivedMemories(paths.agentDir(agent))
  assert.deepEqual(entries.map(e => e.file), ['api-0.md'])
  assert.equal(await dir.read('api-0.md'), null)
  assert.ok(await dir.read('api-1.md'))
})
