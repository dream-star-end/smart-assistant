import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { sha256Hex } from '@openclaude/kernel'
import {
  getSessionsDb, indexTurn, isPersonalMemoryRecallEnabled, loadAutoDreamQueue, MemoryDir,
  recordAutoDreamSuccessfulSession, settleAutoDreamQueue, deleteClientSession,
} from '@openclaude/storage'
import { handleMemory, type AgentHandlersHost } from '../agentHandlers.js'
import { AutoDreamService } from '../autoDream.js'
import { parseAutoDreamPolicy } from '../autoDreamPolicy.js'
import { matchMemorySource, retireMemorySource, verifiedMemoryOrigin } from '../memoryProvenance.js'
import { GatewayRuntimeState } from '../gatewayRuntimeState.js'
import { installMemoryControlsPort } from '../memoryTurnObserver.js'
import { handleClientSessionsHttp, type ClientSessionsHttpIo } from '../routes/clientSessions.js'
GatewayRuntimeState.installFeaturePorts()
installMemoryControlsPort()

const owner = 'c:100'
const model = { enabled: true, mode: 'legacy_memory_v1', modelId: 'test', modelName: 'test',
  minNewSessions: 1, minIntervalHours: 24 } as const

it('owner switch affects personal suggestions across aliases, not stored content or ordinary writes', async () => {
  const store = new MemoryDir('main')
  const entry = await store.write('kept.md', '---\nname: preserved\ntype: user\n---\nvalue')
  assert.ok(entry.ok)
  const update = async (body: unknown, agent = 'main') => {
    let status = 0
    const host = {
      readJsonBody: async () => body, getUserId: () => owner,
      sendJson: (_: unknown, code: number) => { status = code },
      sendError: (_: unknown, code: number) => { status = code },
    } as unknown as AgentHandlersHost
    await handleMemory.call(host, { method: 'PUT' } as IncomingMessage, {} as ServerResponse, agent, 'memory')
    return status
  }
  assert.equal(isPersonalMemoryRecallEnabled('main'), true)
  assert.equal(await update({ personalRecallEnabled: false, other: true }), 410)
  assert.equal(await update({ personalRecallEnabled: false }, 'sub'), 410)
  assert.equal(isPersonalMemoryRecallEnabled('sub'), true)
  assert.equal(await update({ personalRecallEnabled: false }), 200)
  assert.equal(isPersonalMemoryRecallEnabled('sub'), false)
  assert.equal((await store.read('kept.md'))?.version, entry.version)
  assert.equal(await update({ personalRecallEnabled: true }), 200)
  assert.equal(isPersonalMemoryRecallEnabled('main'), true)
})

it('binds only a unique user excerpt, not the first session or assistant; deletion retires only the unchanged derived note', async () => {
  const agentId = 'origin'
  const db = await getSessionsDb()
  const snippets = ['统一使用中文周报，附上统计表', '统一使用中文周报，保留上周对比']
  const events = []
  for (const [i, userText] of snippets.entries()) {
    const sessionKey = 'local-origin-' + i
    const peerId = 'visible-origin-' + i
    db.prepare('INSERT INTO client_sessions(id,user_id,agent_id,created_at,last_at,updated_at) VALUES(?,?,?,1,1,1)')
      .run(peerId, owner, agentId)
    await indexTurn(sessionKey, 1, userText, 'I suggest a weekly summary')
    const markerSeq = await recordAutoDreamSuccessfulSession({
      agentId, sessionId: sessionKey, channel: 'webchat', completedAt: Date.now(),
      source: { userId: owner, projectId: null, turnIdx: 1, userHash: sha256Hex(userText), peerId },
    })
    events.push({ agentId, userId: owner, channel: 'webchat', sessionKey, markerSeq, userText,
      assistantText: 'I suggest a weekly summary' })
  }
  const page = await loadAutoDreamQueue({ agentId, userId: owner, afterSeq: 0, limit: 10 })
  assert.equal(matchMemorySource('统一使用中文周报', snippets, page.sources)?.seq, page.sources[1]?.seq)
  assert.equal(matchMemorySource('a weekly summary', snippets, page.sources), undefined)
  const svc = new AutoDreamService({
    policyClient: { get: async () => model } as never,
    runModel: async input => {
      assert.doesNotMatch(input.prompt, /local-origin-|visible-origin-/)
      return JSON.stringify({ upserts: [{ file: 'weekly-comparison.md', type: 'user',
        name: '周报', description: '对比规则', body: '每周对比', evidence: '保留上周对比' }], deletes: [], summary: '' })
    },
  })
  await svc.maybeSchedule(events[1]!)
  const mem = new MemoryDir(agentId)
  const file = 'weekly-comparison.md'
  const hit = await mem.read(file)
  assert.ok(hit)
  const read = (id = owner, content = hit.content) => verifiedMemoryOrigin(id, agentId, file, content)
  assert.deepEqual(await read(), { sourceSessionId: 'visible-origin-1', sourceSessionVerified: true })
  assert.deepEqual(await read('other'), {})
  assert.deepEqual(await read(owner, hit.content + 'changed'), {})
  await retireMemorySource(owner, 'visible-origin-0')
  assert.ok(await mem.read(file))
  assert.ok(await deleteClientSession('visible-origin-1', owner))
  assert.deepEqual(await read(), {})
  await retireMemorySource(owner, 'visible-origin-1')
  assert.equal(await mem.read(file), null)
  assert.equal((await mem.readPaused(file))?.version, hit.version)
})

it('a revoked and re-enabled learning grant cannot consume a previous queued source', async () => {
  const agentId = 'old-grant'
  const grant = '1'.repeat(32)
  const next = '2'.repeat(32)
  const key = { agentId, userId: owner, afterSeq: 0 }
  const seq = await recordAutoDreamSuccessfulSession({
    agentId, sessionId: 'old-grant-1', channel: 'webchat', completedAt: 2,
    source: { userId: owner, projectId: null, turnIdx: 1, userHash: sha256Hex('old'), awaitPolicy: true },
  })
  await settleAutoDreamQueue({ ...key, reviewed: [], learningEpoch: grant, decision: { seq, allowed: true } })
  assert.equal((await loadAutoDreamQueue({ ...key, learningEpoch: grant, limit: 5 })).sources.length, 1)
  assert.equal((await loadAutoDreamQueue({ ...key, learningEpoch: next, limit: 5 })).sources.length, 0)
  assert.equal((await loadAutoDreamQueue({ ...key, limit: 5 })).sources.length, 0)
  assert.deepEqual(parseAutoDreamPolicy({ ...model, learningEpoch: 'bad' }), { enabled: false })
})

it('DELETE /api/sessions/:id preserves long-term memory by default and retires only when retireMemories=1/true', async () => {
  const db = await getSessionsDb()
  const seedDerivedMemory = async (agentId: string, peerId: string, file: string, snippet: string) => {
    const mem = new MemoryDir(agentId)
    const sessionKey = `local-${peerId}`
    db.prepare('INSERT INTO client_sessions(id,user_id,agent_id,created_at,last_at,updated_at) VALUES(?,?,?,1,1,1)')
      .run(peerId, owner, agentId)
    await indexTurn(sessionKey, 1, snippet, 'ok')
    const markerSeq = await recordAutoDreamSuccessfulSession({
      agentId, sessionId: sessionKey, channel: 'webchat', completedAt: Date.now(),
      source: { userId: owner, projectId: null, turnIdx: 1, userHash: sha256Hex(snippet), peerId },
    })
    const svc = new AutoDreamService({
      policyClient: { get: async () => model } as never,
      runModel: async () => JSON.stringify({
        upserts: [{ file, type: 'user', name: file, description: snippet, body: snippet, evidence: snippet }],
        deletes: [],
        summary: '',
      }),
    })
    await svc.maybeSchedule({
      agentId, userId: owner, channel: 'webchat', sessionKey, markerSeq, userText: snippet, assistantText: 'ok',
    })
    assert.ok(await mem.read(file), `expected ${file} to be written`)
    return mem
  }

  const deleteViaHttp = (peerId: string, query = '') => new Promise<{ status: number; body: unknown }>(resolve => {
    const io = {
      getUserId: () => owner,
      advisorConfigStore: () => ({ deleteSession: async () => {} }),
      sendJson: (_res: ServerResponse, status: number, body: unknown) => resolve({ status, body }),
    } as unknown as ClientSessionsHttpIo
    const handled = handleClientSessionsHttp(
      io,
      { method: 'DELETE' } as IncomingMessage,
      {} as ServerResponse,
      new URL(`http://localhost/api/sessions/${peerId}${query}`),
    )
    assert.equal(handled, true)
  })

  const mem1 = await seedDerivedMemory('del-keep-1', 'sess-keep-mem-1', 'keep-on-delete.md', '默认删聊天保留长期记忆_独特片段A')
  const resDefault = await deleteViaHttp('sess-keep-mem-1')
  assert.deepEqual(resDefault, { status: 200, body: { ok: true } })
  assert.ok(await mem1.read('keep-on-delete.md'), 'default session delete must preserve active long-term memory')
  assert.equal(await mem1.readPaused('keep-on-delete.md'), null)

  const mem2 = await seedDerivedMemory('del-keep-2', 'sess-keep-mem-2', 'keep-on-false.md', '显式关闭retireMemories保留长期记忆_独特片段B')
  const resFalse = await deleteViaHttp('sess-keep-mem-2', '?retireMemories=false')
  assert.deepEqual(resFalse, { status: 200, body: { ok: true } })
  assert.ok(await mem2.read('keep-on-false.md'))

  const mem3 = await seedDerivedMemory('del-retire-1', 'sess-retire-mem-1', 'retire-on-1.md', '显式传参retireMemories=1暂停记忆_独特片段C')
  const resOne = await deleteViaHttp('sess-retire-mem-1', '?retireMemories=1')
  assert.deepEqual(resOne, { status: 200, body: { ok: true } })
  assert.equal(await mem3.read('retire-on-1.md'), null)
  assert.ok(await mem3.readPaused('retire-on-1.md'))

  const mem4 = await seedDerivedMemory('del-retire-2', 'sess-retire-mem-2', 'retire-on-true.md', '显式传参retireMemories=true暂停记忆_独特片段D')
  const resTrue = await deleteViaHttp('sess-retire-mem-2', '?retireMemories=true')
  assert.deepEqual(resTrue, { status: 200, body: { ok: true } })
  assert.equal(await mem4.read('retire-on-true.md'), null)
  assert.ok(await mem4.readPaused('retire-on-true.md'))
})

it('P1-2: personal IM DM channels retain provenance while group chats stay excluded', async () => {
  const { rememberMemoryOrigin } = await import('../memoryProvenance.js')
  const agentId = 'im-origin'
  const mem = new MemoryDir(agentId)
  const dmText = '以后周报统一用英文标题'
  const dmKey = `agent:${agentId}:wechat:dm:wx-user-1`
  await indexTurn(dmKey, 1, dmText, 'ok')
  const dmSeq = await recordAutoDreamSuccessfulSession({
    agentId, sessionId: dmKey, channel: 'wechat', completedAt: Date.now(),
    source: { userId: owner, projectId: null, turnIdx: 1, userHash: sha256Hex(dmText) },
  })
  const groupText = '群里讨论用英文标题'
  const groupKey = `agent:${agentId}:wechat:group:wx-group-1`
  await indexTurn(groupKey, 1, groupText, 'ok')
  await recordAutoDreamSuccessfulSession({
    agentId, sessionId: groupKey, channel: 'wechat', completedAt: Date.now(),
    source: { userId: owner, projectId: null, turnIdx: 1, userHash: sha256Hex(groupText) },
  })
  assert.ok((await mem.applyAutoAdds({
    creates: [
      { file: 'dm-pref.md', content: '---\nname: 周报\ndescription: 英文标题\ntype: user\n---\n英文标题' },
      { file: 'grp-pref.md', content: '---\nname: 群规则\ndescription: 群讨论\ntype: user\n---\n群讨论' },
    ],
  })).ok)
  const page = await loadAutoDreamQueue({ agentId, userId: owner, afterSeq: 0, limit: 10 })
  const dmSrc = page.sources.find(s => s.seq === dmSeq)
  const grpSrc = page.sources.find(s => s.id === groupKey)
  assert.ok(dmSrc && grpSrc)
  const dmNote = (await mem.read('dm-pref.md'))!
  const grpNote = (await mem.read('grp-pref.md'))!
  await rememberMemoryOrigin(owner, agentId, 'dm-pref.md', dmNote.content, dmSrc)
  await rememberMemoryOrigin(owner, agentId, 'grp-pref.md', grpNote.content, grpSrc)
  assert.deepEqual(await verifiedMemoryOrigin(owner, agentId, 'dm-pref.md', dmNote.content), {
    sourceSessionId: dmKey, sourceSessionVerified: true,
  })
  assert.deepEqual(await verifiedMemoryOrigin(owner, agentId, 'grp-pref.md', grpNote.content), {})
})
