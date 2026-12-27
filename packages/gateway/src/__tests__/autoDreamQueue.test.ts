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
