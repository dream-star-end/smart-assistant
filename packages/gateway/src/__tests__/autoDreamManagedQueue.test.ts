import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { sha256Hex } from '@openclaude/kernel'
import {
  indexTurn, loadAutoDreamQueue, MemoryDir, paths, recordAutoDreamSuccessfulSession,
} from '@openclaude/storage'
import { AutoDreamService } from '../autoDream.js'
import { GatewayRuntimeState } from '../gatewayRuntimeState.js'
import { installMemoryControlsPort } from '../memoryTurnObserver.js'
import { retireMemorySource, verifiedMemoryOrigin } from '../memoryProvenance.js'

GatewayRuntimeState.installFeaturePorts()
const { installAssistantBoardPort } = await import('../taskboard/hostBindings.js')
installAssistantBoardPort()
installMemoryControlsPort()

test('managed learning over a full page: an outage cannot advance the oldest probe or consume a paid attempt', async () => {
  const agentId = 'managed-recovery'
  const userId = 'default'
  const policy = {
    enabled: true, mode: 'legacy_memory_v1', modelId: 'fixture', modelName: 'fixture',
    minNewSessions: 5, minIntervalHours: 24,
  }
  const quotes = ['每周简报固定要有上周对比', '所有统计图都要说明金额单位']
  const peer = (i: number) => `webmanaged${i.toString().padStart(5, '0')}`
  const record = async (i: number) => {
    const peerId = peer(i)
    const sessionKey = `agent:${agentId}:webchat:dm:${peerId}`
    const userText = quotes[i] ?? `only-row-${i}!`
    await indexTurn(sessionKey, 1, userText, 'done')
    const markerSeq = await recordAutoDreamSuccessfulSession({
      agentId, sessionId: sessionKey, channel: 'webchat', completedAt: Date.now(),
      source: { userId, projectId: null, turnIdx: 1, peerId, userHash: sha256Hex(userText) },
    })
    return { agentId, userId, sessionKey, channel: 'webchat', markerSeq, userText, assistantText: 'done' }
  }
  const state = async () => JSON.parse(await readFile(paths.agentAutoDreamState(agentId), 'utf8'))
  const env = {
    OC_USER_ID: '307', OPENCLAUDE_V3_MASTER_BASE_URL: 'https://master.invalid',
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture',
  }
  const saved = Object.keys(env).map(k => [k, process.env[k]] as const)
  const old = globalThis.fetch
  const requests: string[][] = []
  const prompts: string[] = []
  try {
    Object.assign(process.env, env)
    globalThis.fetch = async (_url, init) => {
      const { action, sessionIds } = JSON.parse(String(init?.body))
      if (action !== 'dream_scope') throw Error('unexpected fetch')
      const ids = sessionIds as string[]
      requests.push(ids)
      if (requests.length === 1) return Response.json({}, { status: 503 })
      const scopes = Object.fromEntries(ids.filter(id => id !== peer(2)).map(id => [id,
        id === peer(3) ? { bound: true, boardProjectId: 'other' } : { bound: false, boardProjectId: null },
      ]))
      return Response.json({ ok: true, scopes })
    }
    const create = () => new AutoDreamService({
      policyClient: { get: async () => policy } as never,
      runSemanticModel: async () => JSON.stringify({ groups: [] }),
      runModel: async ({ prompt }) => {
        prompts.push(prompt)
        const upserts = quotes.map((evidence, i) => ({
          file: `note-${i}.md`, type: 'feedback', evidence,
          name: i ? '图表说明' : '周报要求', description: evidence, body: evidence,
        }))
        return JSON.stringify({ upserts, deletes: [], summary: 'added' })
      },
    })
    await recordAutoDreamSuccessfulSession({ agentId, sessionId: 'legacy', completedAt: 1, channel: 'webchat' })
    for (let n = 0; n < 100; n++) await record(n)
    await create().maybeSchedule(await record(100))
    assert.equal((await state()).lastAttemptAt, undefined)
    assert.equal(prompts.length, 0)
    assert.equal(requests[0]?.length, 100)
    await create().maybeSchedule(await record(101))
    assert.equal(prompts.length, 1)
    assert.deepEqual(requests[1], requests[0])
    assert.match(prompts[0]!, /每周简报固定要有上周对比/)
    assert.doesNotMatch(prompts[0]!, /only-row-(2|3|100|101)!/)
    assert.deepEqual(requests.map(r => r.length), [100, 100, 8, 2])
    assert.equal((await state()).status, 'success')
    const queue = await loadAutoDreamQueue({ agentId, userId, afterSeq: 0 })
    assert.equal(queue.unknownSources, 1)
    assert.equal(queue.scopedCount, 94)
    assert.equal(queue.pendingSessions, 95)
    // Raw markers include a foreign and a rebound session. The verified
    // settings projection must not promise to learn either of them.
    const status = await create().getPublicStatus(agentId)
    assert.equal(status.pendingSessions, 92)
    assert.equal(status.excludedSources, 2)
    const dir = new MemoryDir(agentId)
    for (const i of [0, 1]) {
      const file = `note-${i}.md`
      const note = await dir.read(file)
      assert.ok(note)
      const read = () => verifiedMemoryOrigin('c:307', agentId, file, note.content)
      assert.deepEqual(await read(), { sourceSessionId: peer(i), sourceSessionVerified: true })
      await retireMemorySource(userId, peer(i))
      assert.deepEqual(await read(), {})
      assert.equal(await dir.read(file), null)
    }
    await create().maybeSchedule(await record(102))
    assert.equal(prompts.length, 1, '24h cadence survives a restart')
  } finally {
    globalThis.fetch = old
    for (const [k, v] of saved) {
      if (v === undefined) Reflect.deleteProperty(process.env, k)
      else process.env[k] = v
    }
  }
})
