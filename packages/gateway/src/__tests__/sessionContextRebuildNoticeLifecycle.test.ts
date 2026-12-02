import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { installFakeCursorWrapper } from './helpers/fakeCursorWrapper.js'

const testHome = await mkdtemp(join(tmpdir(), 'oc-context-notice-'))
process.env.OPENCLAUDE_HOME = testHome
installFakeCursorWrapper()

const {
  closeSessionsDb,
  getMaxTurnIdx,
  hasPersistedTurnActivity,
  insertEvent,
  reserveTurnIndex,
} = await import('../../../storage/src/sessionsDb.js')
const { assertFreshCc5Session } = await import('../cc5SessionBackend.js')
const { SessionManager } = await import('../sessionManager.js')

function makeConfigStub() {
  return {
    version: 1,
    gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' },
    sessions: { dbPath: '' },
    defaults: { model: 'gpt-5.6-sol' },
  } as any
}

// Every manager is shut down before testHome is removed: their runner children
// otherwise keep writing under agents/_platform while after() deletes it (ENOTEMPTY).
const managers: InstanceType<typeof SessionManager>[] = []

function makeManager() {
  const sm = new SessionManager(makeConfigStub())
  managers.push(sm)
  const internals = sm as any
  internals._saveResumeMap = () => {}
  internals._resumeMap.clear()
  internals._resumeMapTimestamps.clear()
  internals._resumeMapProvider.clear()
  internals._resumeMapLastCost.clear()
  return sm
}

function recordNativePrewarmId(sm: InstanceType<typeof SessionManager>, key: string, id: string) {
  const session = (sm as any).sessions.get(key)
  session.runner.emit('session_id', id)
  // makeManager stubs _saveResumeMap; mirror its synchronous in-memory overlay.
  ;(sm as any)._resumeMap.set(key, id)
  assert.equal(session.ccbSessionId, id)
  assert.equal((sm as any)._resumeMapProvider.get(key), 'codex')
}

const agent = { id: 'main', model: 'gpt-5.6-sol' } as any

after(async () => {
  for (const sm of managers) await sm.shutdownAll()
  await closeSessionsDb()
  // A runner child can still flush under agents/_platform for a moment after
  // shutdownAll (CI: ENOTEMPTY, OCV5-448); rm retries ENOTEMPTY natively.
  await rm(testHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

test('switching an untouched Codex prewarm with a native thread id to Cursor creates no rebuild notice', async () => {
  const sm = makeManager()
  const key = 'agent:main:webchat:dm:fresh-prewarm-cursor'
  const prewarmed = await sm.getOrCreate({
    sessionKey: key,
    agent,
    channel: 'webchat',
    peerId: 'fresh-prewarm-cursor',
    model: 'gpt-5.6-sol',
  })
  assert.equal(prewarmed.turns, 0)
  assert.equal(await hasPersistedTurnActivity([key]), false)
  recordNativePrewarmId(sm, key, 'codex-prewarm-thread-without-turn')
  assert.equal((sm as any)._resumeMap.get(key), 'codex-prewarm-thread-without-turn')
  assert.equal(await hasPersistedTurnActivity([key]), false)

  const cursor = await sm.getOrCreate({
    sessionKey: key,
    agent,
    channel: 'webchat',
    peerId: 'fresh-prewarm-cursor',
    model: 'cursor-grok-4.6-high',
  })

  assert.equal(cursor.providerTag, 'cursor')
  assert.equal(cursor._contextRebuildNotice, undefined)
})

test('a durable turn reservation preserves the switch notice before async FTS indexing', async () => {
  const sm = makeManager()
  const key = 'agent:main:webchat:dm:reserved-pre-fts-cursor'
  const prewarmed = await sm.getOrCreate({
    sessionKey: key,
    agent,
    channel: 'webchat',
    peerId: 'reserved-pre-fts-cursor',
    model: 'gpt-5.6-sol',
  })
  assert.equal(prewarmed.turns, 0)
  recordNativePrewarmId(sm, key, 'codex-thread-with-reserved-turn')
  assert.equal((sm as any)._resumeMap.get(key), 'codex-thread-with-reserved-turn')

  assert.equal(await reserveTurnIndex(key), 1)
  assert.equal(await getMaxTurnIdx([key]), 0, 'the async FTS projection is intentionally absent')
  assert.equal(await hasPersistedTurnActivity([key]), true)

  const cursor = await sm.getOrCreate({
    sessionKey: key,
    agent,
    channel: 'webchat',
    peerId: 'reserved-pre-fts-cursor',
    model: 'cursor-grok-4.6-high',
  })

  assert.equal(cursor.providerTag, 'cursor')
  assert.equal(cursor._contextRebuildNotice, 'engine-switch')
})

test('zero-execution crashed start does not trap remote session in CC5_BACKEND_REQUIRES_NEW_SESSION', async () => {
  const peer = 'zero-exec-remote-retry'
  const key = `agent:main:webchat:dm:${peer}`
  assert.equal(await reserveTurnIndex(key), 1)
  assert.equal(await hasPersistedTurnActivity([key, peer]), true, 'unproven reservation stays fail-closed')

  await insertEvent({
    id: 'ev-zero-exec-crash-1',
    type: 'turn.completed',
    timestamp: Date.now(),
    agentId: 'main',
    sessionKey: key,
    peerId: peer,
    channel: 'webchat',
    schemaVersion: 1,
    payload: JSON.stringify({
      turnIndex: 1,
      terminalStatus: 'crashed',
      toolCalls: 0,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        costUsd: 0,
      },
    }),
  })

  assert.equal(await hasPersistedTurnActivity([key, peer]), false)
  await assert.doesNotReject(
    assertFreshCc5Session({
      executionBackend: {
        kind: 'remote-driver-v4',
        version: 4,
        engineId: 'antigravity',
        authorityEngine: 'antigravity',
        driverId: 'antigravity',
        driverVersion: '1.0.0',
        sessionKey: key,
        operationId: 'ed6f0801-5245-48d3-9927-9fa551567038',
        generation: '1',
        profileId: 'p1',
        authEpoch: 'e1',
      },
      sessionIds: [key, peer],
      hasPersistedTurnActivity,
    }),
  )

  // Adding a second reservation without a proven zero-exec crash turns it back to fail-closed.
  assert.equal(await reserveTurnIndex(key), 2)
  assert.equal(await hasPersistedTurnActivity([key, peer]), true)
})

test('crashed turn with non-zero token usage still counts as persisted turn activity (fail-closed)', async () => {
  const peer = 'nonzero-crash-remote'
  const key = `agent:main:webchat:dm:${peer}`
  assert.equal(await reserveTurnIndex(key), 1)
  await insertEvent({
    id: 'ev-nonzero-crash-1',
    type: 'turn.completed',
    timestamp: Date.now(),
    agentId: 'main',
    sessionKey: key,
    peerId: peer,
    channel: 'webchat',
    schemaVersion: 1,
    payload: JSON.stringify({
      turnIndex: 1,
      terminalStatus: 'crashed',
      toolCalls: 0,
      usage: {
        inputTokens: 42,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        costUsd: 0,
      },
    }),
  })
  assert.equal(await hasPersistedTurnActivity([key, peer]), true)
  await assert.rejects(
    assertFreshCc5Session({
      executionBackend: {
        kind: 'remote-driver-v4',
        version: 4,
        engineId: 'antigravity',
        authorityEngine: 'antigravity',
        driverId: 'antigravity',
        driverVersion: '1.0.0',
        sessionKey: key,
        operationId: 'ed6f0801-5245-48d3-9927-9fa551567038',
        generation: '1',
        profileId: 'p1',
        authEpoch: 'e1',
      },
      sessionIds: [key, peer],
      hasPersistedTurnActivity,
    }),
    /CC5_BACKEND_REQUIRES_NEW_SESSION/,
  )
})
