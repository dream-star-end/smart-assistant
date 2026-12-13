import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AssistantCallbackInbox, OperationConflict } from '../callbackInbox.js'
import { AssistantCallbackDelivery } from '../callbackDelivery.js'
import { injectSendToAgentCallback, type DelegateCallbacksHost } from '../../delegateCallbacks.js'
import { DecisionRouter } from '../decisionRouter.js'
import { disableAssistantOrchestratorSession, enableAssistantOrchestratorSession } from '../orchestratorGuard.js'

const key = 'agent:main:webchat:dm:web-parent'
const op = { operationId: 'op', userId: 'u', requestHash: 'sha', jobId: 'j', agentId: 'agent', status: 'running' } as const
const callback = { userId: 'u', originSessionKey: key, jobId: 'j', terminalVersion: 1,
  notifyPolicy: 'immediate', payload: { output: 'result' } } as const

test('SQLite restart preserves exact receipt, rejects same-key cross-user/parameter reuse and duplicate terminals', () => {
  const home = mkdtempSync(join(tmpdir(), 'assistant-inbox-'))
  const path = join(home, 'inbox.db')
  let inbox = new AssistantCallbackInbox(path)
  try {
    assert.equal(inbox.upsertOperation(op).reused, false)
    assert.equal(inbox.enqueueCallback(callback).reused, false)
    inbox.setMode('u', key, true)
    inbox.close()
    inbox = new AssistantCallbackInbox(path)
    const replay = inbox.upsertOperation({ ...op, jobId: 'other' })
    assert.equal(replay.reused, true)
    assert.equal(replay.operation.jobId, 'j')
    assert.throws(() => inbox.upsertOperation({ ...op, requestHash: 'different' }), OperationConflict)
    assert.throws(() => inbox.upsertOperation({ ...op, userId: 'another' }), OperationConflict)
    assert.deepEqual(inbox.modes(), [{ sessionKey: key, userId: 'u' }])
    const duplicate = inbox.enqueueCallback({ ...callback, payload: { output: 'overwrite' } })
    assert.equal(duplicate.reused, true)
    assert.equal(duplicate.item.payload.output, 'result')
    assert.equal(inbox.peekPending('u').length, 1)
  } finally {
    inbox.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('bounded atomic batches isolate owners and sessions, ack is idempotent and distinct from read', () => {
  const inbox = new AssistantCallbackInbox(':memory:')
  try {
    for (const row of [callback, { ...callback, terminalVersion: 2 }, { ...callback, userId: 'other' },
      { ...callback, originSessionKey: 'different' }]) assert.equal(inbox.enqueueCallback(row).reused, false)
    const first = inbox.drainCoalescedBatch('u', key, 1)
    assert.equal(first[0].terminalVersion, 1)
    assert.equal(inbox.markDelivered(first[0].id), 0)
    assert.equal(inbox.countUnread('u'), 3)
    assert.equal(inbox.drainCoalescedBatch('u', key).length, 1)
    assert.equal(inbox.drainCoalescedBatch('u', key).length, 0)
    assert.equal(inbox.markRead('u', 'j'), 2)
    assert.equal(inbox.countUnread('u'), 1)
    assert.equal(inbox.peekPending('other').length, 1)
    assert.equal(inbox.listRecentItems('u').length, 3)
  } finally { inbox.close() }
})

test('real callback entry persists before synthetic lock; quiet and busy do not inject; idle ack suppresses replay', async () => {
  const inbox = new AssistantCallbackInbox(':memory:')
  const parent = { _activeClientTurnCount: 1 }
  const delivery = new AssistantCallbackDelivery(inbox, () => parent, async () => ({ kind: 'injected' }), error => { throw error })
  enableAssistantOrchestratorSession(key)
  const args = { jobId: 'j', agentId: 'agent', userId: 'u', parentSessionKey: key, goal: 'task', output: 'done' }
  let attempts = 0
  const fixture: Partial<DelegateCallbacksHost> = {
    assistantRoutesIo: { delivery },
    _acquireSyntheticTurnBarrier: async () => { throw Error('must not contend for parent') },
  }
  const host = fixture as DelegateCallbacksHost
  try {
    assert.equal((await injectSendToAgentCallback.call(host, args)).kind, 'injected')
    assert.equal(inbox.peekPending('u').length, 1)
    parent._activeClientTurnCount = 0
    const inject = async () => {
      attempts++
      assert.equal(inbox.peekPending('u')[0].jobId, 'j')
      return { kind: 'injected' } as const
    }
    await delivery.accept(args, key, inject)
    await delivery.accept(args, key, inject)
    assert.equal(attempts, 1)
    const decision = await new DecisionRouter().route({ goal: 'task', notifyPolicy: 'quiet_pill' })
    inbox.upsertOperation({ ...op, jobId: 'quiet', routeDecision: decision })
    assert.equal((await injectSendToAgentCallback.call(host, { ...args, jobId: 'quiet' })).kind, 'injected')
    assert.equal(inbox.peekPending('u')[0].notifyPolicy, 'quiet_pill')
    delivery.acknowledgeQuiet(inbox.listRecentItems('u'))
    assert.equal(inbox.peekPending('u').length, 0)
    assert.equal(inbox.countUnread('u'), 2)
  } finally {
    delivery.stop()
    disableAssistantOrchestratorSession(key)
    inbox.close()
  }
})
