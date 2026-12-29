import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { sha256Hex } from '@openclaude/kernel'

process.env.OPENCLAUDE_HOME = await mkdtemp(join(tmpdir(), 'oc-dream-queue-'))
const { AutoDreamService } = await import('../autoDream.js')
const { GatewayRuntimeState } = await import('../gatewayRuntimeState.js')
GatewayRuntimeState.installFeaturePorts()
const { installAssistantBoardPort } = await import('../taskboard/hostBindings.js')
installAssistantBoardPort()
const { installMemoryControlsPort } = await import('../memoryTurnObserver.js')
installMemoryControlsPort()
const {
  KernelFileLockBusyError, MemoryDir, indexTurn, loadAutoDreamQueue, paths,
  recordAutoDreamSuccessfulSession, pruneAutoDreamSuccessEvents, scanAutoDreamSuccessfulSessions,
} = await import('@openclaude/storage')
const policy = {
  enabled: true, mode: 'legacy_memory_v1', modelId: 'test-model', modelName: 'Test',
  minNewSessions: 1, minIntervalHours: 24,
}
const day = 86_400_000
const noop = JSON.stringify({ upserts: [], deletes: [], summary: 'no changes' })
const readState = async (id: string) => JSON.parse(await readFile(paths.agentAutoDreamState(id), 'utf8'))

async function record(agentId: string, id: number, options: {
  skipIndex?: boolean; projectId?: string; userId?: string; text?: string
} = {}) {
  const sessionKey = `${agentId}-${id}`
  const userText = options.text ?? `marker-${id}!`
  const assistantText = 'done'
  const userId = options.userId ?? 'owner'
  const channel = 'webchat'
  if (!options.skipIndex) await indexTurn(sessionKey, 1, userText, assistantText)
  const markerSeq = await recordAutoDreamSuccessfulSession({
    agentId, sessionId: sessionKey, channel, completedAt: Date.now(),
    source: { userId, projectId: options.projectId ?? null, turnIdx: 1, userHash: sha256Hex(userText) },
  })
  return { agentId, userId, sessionKey, userText, assistantText, channel, markerSeq, projectId: options.projectId }
}

test('oldest eight of twelve; concurrent insert stays queued and is not charged twice', async () => {
  const id = 'queue-batch'
  const rows: Awaited<ReturnType<typeof record>>[] = []
  for (let i = 1; i <= 12; i++) rows.push(await record(id, i))
  let now = Date.now()
  let calls = 0
  const service = new AutoDreamService({
    policyClient: { get: async () => policy } as never, now: () => now,
    runModel: async (input) => {
      calls++
      assert.equal(input.memoryJob, 'extract')
      if (calls === 1) {
        assert.match(input.prompt, /marker-1!/)
        assert.doesNotMatch(input.prompt, /marker-(9|12)!/)
        rows.push(await record(id, 13))
      } else {
        assert.match(input.prompt, /marker-13!/)
        assert.doesNotMatch(input.prompt, /marker-1!/)
      }
      return noop
    },
  })
  await service.maybeSchedule(rows[11]!)
  assert.equal((await service.getPublicStatus(id)).pendingSessions, 5)
  assert.equal((await readState(id)).sessionsProcessedThroughSeq, rows[7]!.markerSeq)
  await service.maybeSchedule(rows[12]!)
  assert.equal(calls, 1)
  now += day
  await service.maybeSchedule(rows[12]!)
  assert.equal(calls, 2)
  assert.equal((await service.getPublicStatus(id)).pendingSessions, 0)
})

test('scope, missing FTS, unbound history and a partial turn survive a mode switch', async () => {
  const id = 'queue-gaps'
  const missing = await record(id, 1, { skipIndex: true })
  await record(id, 2, { projectId: 'other-project' })
  await record(id, 3, { userId: 'different-user' })
  await recordAutoDreamSuccessfulSession({agentId: id, sessionId: 'unbound', completedAt: 1, channel: 'webchat'})
  await record(id, 4, { text: 'x'.repeat(1200) + 'tail!' })
  const latest = await record(id, 5)
  let now = Date.now()
  const prompts: string[] = []
  const service = new AutoDreamService({
    policyClient: { get: async () => policy } as never, now: () => now,
    runModel: async ({ prompt }) => { prompts.push(prompt); return noop },
  })
  await service.maybeSchedule(latest)
  assert.doesNotMatch(prompts[0]!, /marker-[123]!|tail!/)
  assert.match(prompts[0]!, /marker-5!/)
  assert.equal((await service.getPublicStatus(id)).pendingSessions, 5)
  const first = await readState(id)
  assert.ok(first.sessionsProcessedThroughSeq < missing.markerSeq)
  await pruneAutoDreamSuccessEvents(id, latest.markerSeq, 'optimizer_v2')
  assert.equal((await scanAutoDreamSuccessfulSessions({agentId: id, channels: ['webchat']})).sessions.length, 6)
  await indexTurn(missing.sessionKey, 1, missing.userText, missing.assistantText)
  now += day
  await service.maybeSchedule(latest)
  assert.match(prompts[1]!, /marker-1!/)
  assert.match(prompts[1]!, /tail!/)
  assert.doesNotMatch(prompts[1]!, /marker-[235]!/)
  assert.equal((await service.getPublicStatus(id)).pendingSessions, 3)
  assert.equal((await loadAutoDreamQueue({agentId: id, afterSeq: 0})).unknownSources, 1)
})

test('a storage barrier collision replays the validated commit after restart without a model call', async () => {
  const id = 'queue-replay'
  const trigger = await record(id, 1)
  let calls = 0
  const createService = () => new AutoDreamService({
    policyClient: { get: async () => policy } as never,
    runModel: async () => {
      calls++
      return JSON.stringify({
        upserts: [{ file: 'note.md', type: 'user', name: 'locale', description: 'preferred locale', body: 'zh' }],
        deletes: [], summary: 'added',
      })
    },
  })
  const original = MemoryDir.prototype.applyAutoAdds
  try {
    MemoryDir.prototype.applyAutoAdds = async () => { throw new KernelFileLockBusyError() }
    await createService().maybeSchedule(trigger)
  } finally {
    MemoryDir.prototype.applyAutoAdds = original
  }
  const interrupted = await readState(id)
  assert.ok(interrupted.prepared)
  assert.equal(interrupted.sessionsProcessedThroughSeq, undefined)
  await createService().maybeSchedule(trigger)
  assert.equal(calls, 1)
  const final = await readState(id)
  assert.equal(final.status, 'success')
  assert.equal(final.prepared, undefined)
  assert.equal(final.sessionsProcessedThroughSeq, trigger.markerSeq)
  assert.match(await readFile(paths.agentMemoryFile(id, 'note.md'), 'utf8'), /zh/)
})

test('revoking learning during inference forbids writes and cursor movement', async () => {
  const id = 'queue-revoked'
  const trigger = await record(id, 1)
  let enabled = true
  const service = new AutoDreamService({
    policyClient: { get: async () => ({ ...policy, enabled }) } as never,
    runModel: async () => {
      enabled = false
      return JSON.stringify({
        upserts: [{ file: 'note.md', type: 'user', name: 'locale', description: 'locale', body: 'zh' }],
        deletes: [], summary: 'added',
      })
    },
  })
  await service.maybeSchedule(trigger)
  assert.equal((await readState(id)).status, 'failed')
  assert.equal((await readState(id)).sessionsProcessedThroughSeq, undefined)
  assert.equal((await service.getPublicStatus(id)).pendingSessions, 1)
  assert.equal((await new MemoryDir(id).list()).length, 0)
})

test('enhanced consent is frozen: a mid-run upgrade cannot authorize previously collected work', async () => {
  const trigger = await record('queue-authorization', 1)
  let enhanced = false
  let l2 = 0
  const service = new AutoDreamService({
    policyClient: { get: async () => ({ ...policy, ...(enhanced ? { enhanced: true } : {}) }) } as never,
    runModel: async (input) => {
      assert.equal(input.enhanced, undefined)
      enhanced = true
      return noop
    },
    runSemanticModel: async () => { l2++; return noop },
  })
  await service.maybeSchedule(trigger)
  assert.equal(l2, 0)
  const state = await readState(trigger.agentId)
  assert.equal(state.status, 'failed')
  assert.equal(state.sessionsProcessedThroughSeq, undefined)
})

test('a marker captured while disabled cannot be admitted by a later opt-in', async () => {
  const agentId = 'queue-opt-in'
  const markerSeq = await recordAutoDreamSuccessfulSession({
    agentId, sessionId: 'before-consent', channel: 'webchat', completedAt: Date.now(),
    source: { userId: 'owner', projectId: null, turnIdx: 1, userHash: sha256Hex('old'), awaitPolicy: true },
  })
  await indexTurn('before-consent', 1, 'old', 'done')
  let enabled = false
  const prompts: string[] = []
  const service = new AutoDreamService({
    policyClient: { get: async () => ({ ...policy, enabled }) } as never,
    runModel: async ({prompt}) => { prompts.push(prompt); return noop },
  })
  await service.maybeSchedule({
    agentId, userId: 'owner', markerSeq, sessionKey: 'before-consent',
    channel: 'webchat', userText: 'old', assistantText: 'done',
  })
  enabled = true
  await service.maybeSchedule(await record(agentId, 2))
  assert.equal(prompts.length, 1)
  assert.doesNotMatch(prompts[0]!, /before-consent/)
  assert.equal((await service.getPublicStatus(agentId)).pendingSessions, 0)
})

test('an unreadable full page rotates after restart without advancing or consuming gaps', async () => {
  const agentId = 'queue-deferred-page'
  const first = await record(agentId, 1, { skipIndex: true })
  for (let i = 2; i <= 100; i++) await record(agentId, i, { skipIndex: true })
  const eligible = await record(agentId, 101)
  let now = Date.now()
  const prompts: string[] = []
  const service = () => new AutoDreamService({
    policyClient: { get: async () => policy } as never,
    now: () => now,
    runModel: async ({ prompt }) => { prompts.push(prompt); return noop },
  })

  await service().maybeSchedule(eligible)
  const deferred = await readState(agentId)
  assert.equal(prompts.length, 0)
  assert.equal(deferred.lastAttemptAt, undefined)
  assert.equal(deferred.sessionsProcessedThroughSeq, undefined)
  assert.equal(deferred.counts.sessionsSinceLastSuccess, 101)

  // The extra trigger must not move the end of this bounded pass.
  const later = await record(agentId, 102)
  await service().maybeSchedule(later)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0]!, /marker-101!/)
  assert.doesNotMatch(prompts[0]!, /marker-102!/)
  const processed = await readState(agentId)
  assert.ok(processed.sessionsProcessedThroughSeq < first.markerSeq)
  assert.equal(processed.counts.sessionsSinceLastSuccess, 101)

  // A recovered gap becomes eligible again on wraparound, without replaying 101.
  await indexTurn(first.sessionKey, 1, first.userText, first.assistantText)
  now += day
  await service().maybeSchedule(later)
  assert.equal(prompts.length, 2)
  assert.match(prompts[1]!, /marker-1!/)
  assert.doesNotMatch(prompts[1]!, /marker-101!/)
  const recovered = await readState(agentId)
  assert.equal(recovered.sessionsProcessedThroughSeq, first.markerSeq)
  assert.equal(recovered.counts.sessionsSinceLastSuccess, 100)
})

test('V5 container uses Master dream_scope when local SQLite client_sessions is empty and prunes single-consumer events (OCV5-1729)', async () => {
  const { createServer } = await import('node:http')
  const { ASSISTANT_SESSIONS_INTERNAL_PATH } = await import('@openclaude/protocol')
  const agentId = 'queue-master-scope'
  const peerPersonal = 'webpersonal0001'
  const peerProject = 'webproject0002'
  const peerForeign = 'webforeign0003'
  const seenActions: unknown[] = []
  let failMaster = false

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    if (req.url === ASSISTANT_SESSIONS_INTERNAL_PATH && req.headers.authorization === 'Bearer oc-v3.7.secret') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      seenActions.push(body)
      if (failMaster) {
        res.statusCode = 503
        res.end('{}')
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          ok: true,
          scopes: {
            [peerPersonal]: { bound: false, boardProjectId: null },
            [peerProject]: { bound: true, boardProjectId: 'proj-alpha' },
          },
        }),
      )
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const prevBase = process.env.OPENCLAUDE_V3_MASTER_BASE_URL
  const prevTok = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN
  const prevUid = process.env.OC_USER_ID
  try {
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    process.env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${addr.port}`
    process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'oc-v3.7.secret'
    process.env.OC_USER_ID = '3'

    const recordWithPeer = async (peerId: string, text: string, projectId: string | null = null) => {
      const sessionKey = `agent:${agentId}:webchat:dm:${peerId}`
      await indexTurn(sessionKey, 1, text, 'done')
      const markerSeq = await recordAutoDreamSuccessfulSession({
        agentId,
        sessionId: sessionKey,
        channel: 'webchat',
        completedAt: Date.now(),
        source: { userId: 'default', projectId, turnIdx: 1, peerId, userHash: sha256Hex(text) },
      })
      return { agentId, userId: 'default', sessionKey, userText: text, assistantText: 'done', channel: 'webchat', markerSeq }
    }

    const personalTrigger = await recordWithPeer(peerPersonal, '我喜欢中性灰白加蓝色板')
    await recordWithPeer(peerProject, '项目内消息不应进个人学习', null)
    await recordWithPeer(peerForeign, '他人会话不应通过', null)

    const prompts: string[] = []
    const service = new AutoDreamService({
      policyClient: { get: async () => policy } as never,
      runModel: async ({ prompt }) => {
        prompts.push(prompt)
        return noop
      },
    })
    await service.maybeSchedule(personalTrigger)
    assert.equal(prompts.length, 1)
    assert.match(prompts[0]!, /我喜欢中性灰白加蓝色板/)
    assert.doesNotMatch(prompts[0]!, /项目内消息不应进个人学习|他人会话不应通过/)
    assert.ok(seenActions.some((a) => (a as { action?: string }).action === 'dream_scope'))

    // Single-consumer legacy_memory_v1 must prune processed markers <= throughSeq instead of deadlocking.
    const afterPrune = await scanAutoDreamSuccessfulSessions({ agentId, channels: ['webchat'] })
    assert.ok(
      !afterPrune.sessions.some((s) => s.id === personalTrigger.sessionKey),
      'processed personal session marker must be pruned for single active consumer',
    )

    // Master outage must fail closed (never admit unverified peerIds).
    failMaster = true
    const { sourceAllowed } = await import('../autoDreamQueue.js')
    const queue = await loadAutoDreamQueue({ agentId, afterSeq: 0, userId: 'default', limit: 10 })
    const foreignSource = queue.sources.find((s) => s.peerId === peerForeign)
    assert.ok(foreignSource)
    assert.equal(await sourceAllowed(foreignSource, personalTrigger), false)
  } finally {
    server.close()
    if (prevBase === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
    else process.env.OPENCLAUDE_V3_MASTER_BASE_URL = prevBase
    if (prevTok === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN')
    else process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = prevTok
    if (prevUid === undefined) Reflect.deleteProperty(process.env, 'OC_USER_ID')
    else process.env.OC_USER_ID = prevUid
  }
})

test('Optimizer -> Legacy -> Optimizer mode switch preserves unconsumed incremental events for existing consumer watermark (OCV5-1729)', async () => {
  const id = 'queue-mode-switch-watermark'
  const r1 = await record(id, 1)
  const r2 = await record(id, 2)
  const r3 = await record(id, 3)

  // Step 1: Optimizer runs through r1 and records its watermark.
  await pruneAutoDreamSuccessEvents(id, r1.markerSeq, 'optimizer_v2', { activeConsumers: ['optimizer_v2'] })
  assert.deepEqual(
    (await scanAutoDreamSuccessfulSessions({ agentId: id, channels: ['webchat'] })).sessions.map((s) => s.id),
    [r2.sessionKey, r3.sessionKey],
  )

  // Step 2: User switches to Legacy, which consumes r2 & r3 and tries to prune with legacy activeConsumers.
  // Existing optimizer_v2 watermark at r1 MUST prevent deleting r2 & r3!
  await pruneAutoDreamSuccessEvents(id, r3.markerSeq, 'legacy_memory_v1', { activeConsumers: ['legacy_memory_v1'] })
  assert.deepEqual(
    (await scanAutoDreamSuccessfulSessions({ agentId: id, channels: ['webchat'] })).sessions.map((s) => s.id),
    [r2.sessionKey, r3.sessionKey],
  )

  // Step 3: User switches back to Optimizer, which consumes r2 & r3 -> both consumers now at r3 -> pruned!
  await pruneAutoDreamSuccessEvents(id, r3.markerSeq, 'optimizer_v2', { activeConsumers: ['optimizer_v2'] })
  assert.deepEqual(
    (await scanAutoDreamSuccessfulSessions({ agentId: id, channels: ['webchat'] })).sessions,
    [],
  )
})

test('P0-2: distinct sessions aggregation, 20m backlog drain, and transient policy outage preserves done=-1', async () => {
  const id = 'queue-p02-throughput'
  // 1 long session with 10 turns + 7 more distinct sessions = 8 distinct sessions in one batch
  const multiSessionKey = `${id}-multi`
  for (let t = 1; t <= 10; t++) {
    const userText = `multi-turn-${t}!`
    await indexTurn(multiSessionKey, t, userText, 'ok')
    await recordAutoDreamSuccessfulSession({
      agentId: id, sessionId: multiSessionKey, channel: 'webchat', completedAt: Date.now(),
      source: { userId: 'owner', projectId: null, turnIdx: t, userHash: sha256Hex(userText) },
    })
  }
  const others: Awaited<ReturnType<typeof record>>[] = []
  for (let s = 2; s <= 10; s++) others.push(await record(id, s))

  let now = Date.now()
  let policyOnline = false
  const prompts: string[] = []
  const service = new AutoDreamService({
    policyClient: { get: async () => (policyOnline ? policy : null) } as never,
    now: () => now,
    runModel: async ({ prompt }) => { prompts.push(prompt); return noop },
  })

  // Record a turn with awaitPolicy=true while policy is transiently unreachable (null)
  const heldKey = `${id}-held`
  const heldText = 'held-during-outage!'
  await indexTurn(heldKey, 1, heldText, 'ok')
  const heldSeq = await recordAutoDreamSuccessfulSession({
    agentId: id, sessionId: heldKey, channel: 'webchat', completedAt: Date.now(),
    source: { userId: 'owner', projectId: null, turnIdx: 1, userHash: sha256Hex(heldText), awaitPolicy: true },
  })
  await service.maybeSchedule({
    agentId: id, userId: 'owner', sessionKey: heldKey, userText: heldText,
    assistantText: 'ok', channel: 'webchat', markerSeq: heldSeq,
  })
  assert.equal(prompts.length, 0)

  // Policy recovers: batch 1 consumes ALL 10 turns of multiSession + sessions 2..8 (8 distinct sessions!)
  policyOnline = true
  await service.maybeSchedule(others[8]!)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0]!, /multi-turn-1!/)
  assert.match(prompts[0]!, /multi-turn-10!/)
  assert.match(prompts[0]!, /marker-8!/)
  assert.doesNotMatch(prompts[0]!, /marker-9!/)

  // Backlog remains (sessions 9, 10, and held-during-outage): drains after 20m (not 24h)
  now += 20 * 60_000
  await service.maybeSchedule({
    agentId: id, userId: 'owner', sessionKey: heldKey, userText: heldText,
    assistantText: 'ok', channel: 'webchat', markerSeq: heldSeq,
  })
  assert.equal(prompts.length, 2)
  assert.match(prompts[1]!, /marker-9!/)
  assert.match(prompts[1]!, /held-during-outage!/)
})
