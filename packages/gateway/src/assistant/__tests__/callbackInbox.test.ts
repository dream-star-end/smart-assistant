import { assistantDelegation } from '../../delegateAssistantBridge.js'
import { snapshotPeekProjection } from './bootPeekProjection.js'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { AssistantCallbackInbox, OperationConflict } from '../callbackInbox.js'
import { AssistantCallbackDelivery, isWithinQuietHours } from '../callbackDelivery.js'
import {
  _deliverInterruptedSendToAgentIntent,
  injectSendToAgentCallback,
  type DelegateCallbacksHost,
  type InjectSendToAgentCallbackArgs,
} from '../../delegateCallbacks.js'
import type { GatewayLifecycleHost } from '../../gatewayLifecycle.js'
import { ensureEngineNotifier } from '../../delegateGatewayLifecycle.js'
import type { DelegateJobSnapshot } from '../../delegateJobs.js'
import type { GatewayRouteBuilderHost } from '../../contracts/gatewayHostPort.js'
import { DecisionRouter } from '../decisionRouter.js'
import { disableAssistantOrchestratorSession, enableAssistantOrchestratorSession } from '../orchestratorGuard.js'
import {
  buildAssistantRoutesIo,
  ORPHAN_OPERATION_TIMEOUT_MS,
  reconcileDelegateTerminal,
  reconcileOrphanOperations,
} from '../runtime.js'
import { markSteeredReplacedJob, unmarkSteeredReplacedJob } from '../workerSteer.js'

const key = 'agent:main:webchat:dm:web-parent'
const op = { operationId: 'op', userId: 'u', requestHash: 'sha', jobId: 'j', agentId: 'agent', status: 'running' } as const
const callback = { userId: 'u', originSessionKey: key, jobId: 'j', terminalVersion: 1,
  notifyPolicy: 'immediate', payload: { output: 'result' } } as const

const { installAssistantBoardPort } = await import('../../taskboard/hostBindings.js')
installAssistantBoardPort()

test('SQLite restart preserves exact receipt, primary session, rejects same-key cross-user/parameter reuse and duplicate terminals', () => {
  const home = mkdtempSync(join(tmpdir(), 'assistant-inbox-'))
  const path = join(home, 'inbox.db')
  let inbox = new AssistantCallbackInbox(path)
  try {
    assert.equal(inbox.upsertOperation(op).reused, false)
    assert.equal(inbox.enqueueCallback(callback).reused, false)
    inbox.setMode('u', key, true)
    inbox.setPrimarySession({ userId: 'u', sessionId: 'web-assistant-1', agentId: 'main', title: '个人助理' })
    inbox.close()
    inbox = new AssistantCallbackInbox(path)
    const replay = inbox.upsertOperation({ ...op, jobId: 'other' })
    assert.equal(replay.reused, true)
    assert.equal(replay.operation.jobId, 'j')
    assert.throws(() => inbox.upsertOperation({ ...op, requestHash: 'different' }), OperationConflict)
    assert.throws(() => inbox.upsertOperation({ ...op, userId: 'another' }), OperationConflict)
    assert.deepEqual(inbox.modes(), [{ sessionKey: key, userId: 'u' }])
    assert.equal(inbox.getPrimarySession('u')?.sessionId, 'web-assistant-1')
    const duplicate = inbox.enqueueCallback({ ...callback, payload: { output: 'overwrite' } })
    assert.equal(duplicate.reused, true)
    assert.equal(duplicate.item.payload.output, 'result')
    assert.equal(inbox.peekPending('u').length, 1)
  } finally {
    inbox.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('bounded atomic batches isolate owners and sessions; markRead covers pending & delivered; markAllRead clears all', () => {
  const inbox = new AssistantCallbackInbox(':memory:')
  try {
    for (const row of [
      callback,
      { ...callback, terminalVersion: 2 },
      { ...callback, userId: 'other' },
      { ...callback, originSessionKey: 'different', jobId: 'j-pending' },
      { ...callback, jobId: 'j-quiet', notifyPolicy: 'quiet_pill' as const },
    ]) assert.equal(inbox.enqueueCallback(row).reused, false)
    const first = inbox.drainCoalescedBatch('u', key, 1)
    assert.equal(first[0].terminalVersion, 1)
    assert.equal(inbox.markDelivered(first[0].id), 0)
    assert.equal(inbox.countUnread('u'), 4)
    assert.equal(inbox.listUnreadCompleted('u').length, 4)
    assert.equal(inbox.drainCoalescedBatch('u', key).length, 2)
    assert.equal(inbox.drainCoalescedBatch('u', key).length, 0)
    // markRead covers both delivered (j) and pending (j-pending)
    assert.equal(inbox.markRead('u', 'j'), 2)
    assert.equal(inbox.markRead('u', 'j-pending'), 1)
    assert.equal(inbox.countUnread('u'), 1)
    assert.equal(inbox.markAllRead('u'), 1)
    assert.equal(inbox.countUnread('u'), 0)
    assert.equal(inbox.listUnreadCompleted('u').length, 0)
    assert.equal(inbox.peekPending('other').length, 1)
    assert.equal(inbox.listRecentItems('u').length, 4)
  } finally { inbox.close() }
})

test('layered delivery: immediate replays after busy, quiet_pill stays pending without injecting, digest coalesces batch', async () => {
  const inbox = new AssistantCallbackInbox(':memory:')
  const parent = { _activeClientTurnCount: 1 }
  const replayed: InjectSendToAgentCallbackArgs[] = []
  const delivery = new AssistantCallbackDelivery(
    inbox,
    () => parent,
    async args => {
      replayed.push(args)
      return { kind: 'injected' }
    },
    error => { throw error },
    { digestWindowMs: 40, immediateRetryDelayMs: 25, busyRetryDelayMs: 30 },
  )
  enableAssistantOrchestratorSession(key)
  const args = { jobId: 'j', agentId: 'agent', userId: 'u', parentSessionKey: key, goal: 'task', output: 'done' }
  let attempts = 0
  const fixture: Partial<DelegateCallbacksHost> = {
    assistantRoutesIo: { delivery, inbox },
    _acquireSyntheticTurnBarrier: async () => { throw Error('must not contend for parent') },
  }
  const host = fixture as DelegateCallbacksHost
  try {
    // 1. immediate while parent busy: persists to inbox, does not touch barrier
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

    // 2. quiet_pill: stays pending, never triggers chat replay
    const quietDecision = await new DecisionRouter().route({ goal: 'quiet task', notifyPolicy: 'quiet_pill' })
    inbox.upsertOperation({ ...op, operationId: 'op-q', jobId: 'quiet', routeDecision: quietDecision })
    assert.equal((await injectSendToAgentCallback.call(host, { ...args, jobId: 'quiet', goal: 'quiet task' })).kind, 'injected')
    assert.equal(inbox.peekPending('u')[0].notifyPolicy, 'quiet_pill')
    assert.equal(replayed.length, 0)

    // 3. digest: batches multiple callbacks within windowMs into a single merged replay and marks all delivered
    const digestDecision = await new DecisionRouter().route({ goal: 'd1', notifyPolicy: 'digest' })
    inbox.upsertOperation({ ...op, operationId: 'op-d1', jobId: 'digest-1', routeDecision: digestDecision })
    inbox.upsertOperation({ ...op, operationId: 'op-d2', jobId: 'digest-2', routeDecision: digestDecision })
    await injectSendToAgentCallback.call(host, { ...args, jobId: 'digest-1', agentId: 'research-assistant', goal: '调研 A', output: '结论 A' })
    await injectSendToAgentCallback.call(host, { ...args, jobId: 'digest-2', agentId: 'coding-assistant', goal: '修复 B', output: '结论 B' })
    // Not delivered immediately
    assert.equal(replayed.length, 0)
    await new Promise(resolve => setTimeout(resolve, 90))
    assert.equal(replayed.length, 1)
    assert.equal(replayed[0].bypassAssistantInbox, true)
    assert.match(replayed[0].output ?? '', /2 项/)
    assert.match(replayed[0].output ?? '', /调研 A/)
    assert.match(replayed[0].output ?? '', /修复 B/)
    assert.equal(inbox.peekPendingByPolicy('u', key, 'digest').length, 0)
    // quiet_pill item is STILL pending until explicit markRead
    assert.equal(inbox.peekPending('u').length, 1)
    assert.equal(inbox.peekPending('u')[0].jobId, 'quiet')
    assert.equal(inbox.markRead('u', 'quiet'), 1)
    assert.equal(inbox.peekPending('u').length, 0)
  } finally {
    delivery.stop()
    disableAssistantOrchestratorSession(key)
    inbox.close()
  }
})

test('delegate lifecycle notifier blocks inlinePush bypass for assistant orchestrator sessions', async () => {
  const prevSm = process.env.OC_DELEGATE_SM
  const prevDurable = process.env.OC_DELEGATE_DURABLE
  const prevNotifier = process.env.OC_DELEGATE_NOTIFIER
  process.env.OC_DELEGATE_SM = '1'
  process.env.OC_DELEGATE_DURABLE = '1'
  process.env.OC_DELEGATE_NOTIFIER = '1'
  const inbox = new AssistantCallbackInbox(':memory:')
  const delivery = new AssistantCallbackDelivery(inbox, () => undefined, async () => ({ kind: 'injected' }), error => { throw error })
  enableAssistantOrchestratorSession(key)
  let inlineWriteCalled = false
  let injectedViaCallback = false
  const lifecycleHost = {
    _engineNotifier: undefined,
    _delegateJobs: undefined,
    sessions: {
      getByKey: () => ({
        userId: 'u',
        runner: {
          isRunning: true,
          writeDelegateTerminal: async () => {
            inlineWriteCalled = true
            return { ok: true, processAlive: true }
          },
        },
      }),
    },
    injectCronOriginFromTerminal: async () => ({ kind: 'injected' as const }),
    injectSendToAgentCallback: async (cbArgs: InjectSendToAgentCallbackArgs) => {
      injectedViaCallback = true
      return delivery.accept(cbArgs, key, async () => ({ kind: 'injected' as const }))
    },
  } as unknown as GatewayLifecycleHost
  try {
    const notifier = ensureEngineNotifier.call(lifecycleHost)
    assert.ok(notifier)
    const quietDecision = await new DecisionRouter().route({ goal: 'bg', notifyPolicy: 'quiet_pill' })
    inbox.upsertOperation({ ...op, operationId: 'op-bypass', jobId: 'job-bypass', routeDecision: quietDecision })
    const res = await notifier.notify({
      jobId: 'job-bypass',
      agentId: 'coding-assistant',
      parentSessionKey: key,
      parentEngine: 'ccb',
      callback: 'origin-inject',
      callbackEpoch: 1,
      callbackOriginUserId: 'u',
      parallelPolicy: 'each',
      state: 'completed',
      goal: 'bg',
      resultRef: 'all good',
      resultOk: true,
      terminalCommittedAt: Date.now(),
    })
    assert.equal(res.ok, true)
    assert.equal(inlineWriteCalled, false)
    assert.equal(injectedViaCallback, true)
    assert.equal(inbox.peekPending('u')[0]?.jobId, 'job-bypass')
  } finally {
    if (prevSm === undefined) Reflect.deleteProperty(process.env, 'OC_DELEGATE_SM')
    else process.env.OC_DELEGATE_SM = prevSm
    if (prevDurable === undefined) Reflect.deleteProperty(process.env, 'OC_DELEGATE_DURABLE')
    else process.env.OC_DELEGATE_DURABLE = prevDurable
    if (prevNotifier === undefined) Reflect.deleteProperty(process.env, 'OC_DELEGATE_NOTIFIER')
    else process.env.OC_DELEGATE_NOTIFIER = prevNotifier
    delivery.stop()
    disableAssistantOrchestratorSession(key)
    inbox.close()
  }
})

test('terminal & orphan reconciliation updates assistant_operations and backfills inbox to prevent eternal spinner', () => {
  const inbox = new AssistantCallbackInbox(':memory:')
  enableAssistantOrchestratorSession(key)
  try {
    inbox.setMode('u', key, true)
    inbox.setPrimarySession({ userId: 'u', sessionId: 'web-parent', agentId: 'main', title: '个人助理' })
    inbox.upsertOperation({
      operationId: 'op-cutover', userId: 'u', requestHash: 'h1',
      jobId: 'job-cutover', agentId: 'coding-assistant', status: 'running',
    })
    const cutoverSnap: DelegateJobSnapshot = {
      id: 'job-cutover',
      agentId: 'coding-assistant',
      state: 'killed_by_cutover',
      parentSessionKey: key,
      callbackOriginSessionKey: key,
      callbackOriginUserId: 'u',
      fencingEpoch: 1,
      attemptNo: 1,
      checkpointKind: 'none',
      callback: 'origin-inject',
      callbackState: 'pending',
      callbackEpoch: 1,
      kind: 'delegate',
      generation: 1,
    }
    assert.equal(reconcileDelegateTerminal(inbox, cutoverSnap, { goal: '部署任务' }), true)
    assert.equal(inbox.byJob('job-cutover')?.status, 'failed')
    assert.equal(inbox.hasCallbackForJob('u', 'job-cutover'), true)
    const backfilled = inbox.peekPending('u')[0]
    assert.match(String(backfilled.payload.error), /重启中断/)

    // Real callback arriving later enriches a _reconciled pending entry
    const enriched = inbox.enqueueCallback({
      userId: 'u', originSessionKey: key, jobId: 'job-cutover', terminalVersion: 1,
      notifyPolicy: 'immediate', payload: { goal: '部署任务', error: '详细错误原因' },
    })
    assert.equal(enriched.item.payload.error, '详细错误原因')

    // Orphan operation not in liveJobIds and past timeout is auto-closed to failed
    inbox.upsertOperation({
      operationId: 'op-orphan', userId: 'u', requestHash: 'h2',
      jobId: 'job-orphan', agentId: 'research-assistant', status: 'running',
    })
    inbox.upsertOperation({
      operationId: 'op-live', userId: 'u', requestHash: 'h3',
      jobId: 'job-live', agentId: 'research-assistant', status: 'running',
    })
    const now = Date.now()
    // Too fresh -> not yet reaped
    assert.equal(reconcileOrphanOperations(inbox, {
      userId: 'u', liveJobIds: new Set(['job-live']), now: now + 1000, orphanTimeoutMs: 60_000,
    }), 0)
    assert.equal(inbox.byJob('job-orphan')?.status, 'running')

    // Past timeout -> closed to failed + quiet_pill inbox entry
    assert.equal(reconcileOrphanOperations(inbox, {
      userId: 'u', liveJobIds: new Set(['job-live']), now: now + 120_000, orphanTimeoutMs: 60_000,
    }), 1)
    assert.equal(inbox.byJob('job-orphan')?.status, 'failed')
    assert.equal(inbox.byJob('job-live')?.status, 'running')
    assert.equal(inbox.hasCallbackForJob('u', 'job-orphan'), true)
  } finally {
    disableAssistantOrchestratorSession(key)
    inbox.close()
  }
})

test('P0-3: orphan reconciliation skips as-* send-async jobs after 2+ minutes, and runtime.send() closes as completed', async () => {
  const inbox = new AssistantCallbackInbox(':memory:')
  enableAssistantOrchestratorSession(key)
  try {
    inbox.setMode('u', key, true)
    inbox.setPrimarySession({ userId: 'u', sessionId: 'web-parent', agentId: 'main', title: '个人助理' })
    inbox.upsertOperation({
      operationId: 'op-send-async', userId: 'u', requestHash: 'h-as',
      jobId: 'as-1234567890abcdef1234567890abcdef', agentId: 'main', status: 'queued',
    })
    inbox.upsertOperation({
      operationId: 'op-dlg-orphan', userId: 'u', requestHash: 'h-dlg',
      jobId: 'dlgjob-orphan', agentId: 'coding-assistant', status: 'running',
    })
    const future = Date.now() + ORPHAN_OPERATION_TIMEOUT_MS + 60_000
    const count = reconcileOrphanOperations(inbox, {
      userId: 'u',
      liveJobIds: new Set(),
      now: future,
    })
    assert.equal(count, 1)
    // as-* must NOT be misclassified as failed or given a bogus error callback
    assert.equal(inbox.byJob('as-1234567890abcdef1234567890abcdef')?.status, 'queued')
    assert.equal(inbox.hasCallbackForJob('u', 'as-1234567890abcdef1234567890abcdef'), false)
    // Real delegate orphan is still reaped
    assert.equal(inbox.byJob('dlgjob-orphan')?.status, 'failed')
    assert.equal(inbox.hasCallbackForJob('u', 'dlgjob-orphan'), true)
  } finally {
    disableAssistantOrchestratorSession(key)
    inbox.close()
  }

  // Verify buildAssistantRoutesIo().send() resolves with status: 'completed'
  const prevOriginUrl = process.env.OC_V3_CRON_ORIGIN_INJECT_URL
  Reflect.deleteProperty(process.env, 'OC_V3_CRON_ORIGIN_INJECT_URL')
  const gw = {
    log: { warn() {} },
    sessions: { getByKey: () => undefined, sessions: new Map() },
  } as unknown as GatewayRouteBuilderHost
  const io = buildAssistantRoutesIo(gw, {
    delegation: assistantDelegation, snapshotPeekProjection,
    dbPath: ':memory:',
    router: Promise.resolve(new DecisionRouter({ enabled: false })),
    port: () => undefined,
    replay: async () => ({ kind: 'injected' }),
    sendLocal: async () => ({ kind: 'injected' }),
  })
  try {
    const receipt = await io.send('u', { sessionId: 'web-child', agentId: 'main' }, '继续处理', 'op-send-done')
    assert.match(receipt.jobId, /^as-/)
    assert.equal(receipt.status, 'completed')
  } finally {
    if (prevOriginUrl !== undefined) process.env.OC_V3_CRON_ORIGIN_INJECT_URL = prevOriginUrl
    io.delivery?.stop()
    io.inbox.close()
  }
})

test('P1-1: terminal reconciliation and interrupted intent recovery nudge delivery for immediate/digest while keeping quiet_pill silent', async () => {
  const inbox = new AssistantCallbackInbox(':memory:')
  const replayed: InjectSendToAgentCallbackArgs[] = []
  const delivery = new AssistantCallbackDelivery(
    inbox,
    () => ({ _activeClientTurnCount: 0, userId: 'u' }),
    async args => {
      replayed.push(args)
      return { kind: 'injected' }
    },
    error => { throw error },
    { digestWindowMs: 35, immediateRetryDelayMs: 20, busyRetryDelayMs: 25 },
  )
  enableAssistantOrchestratorSession(key)
  try {
    inbox.setMode('u', key, true)
    const immDecision = await new DecisionRouter().route({ goal: 'imm', notifyPolicy: 'immediate' })
    const digestDecision = await new DecisionRouter().route({ goal: 'dig', notifyPolicy: 'digest' })
    const quietDecision = await new DecisionRouter().route({ goal: 'qui', notifyPolicy: 'quiet_pill' })

    inbox.upsertOperation({ ...op, operationId: 'op-rec-imm', jobId: 'job-rec-imm', routeDecision: immDecision })
    inbox.upsertOperation({ ...op, operationId: 'op-rec-dig', jobId: 'job-rec-dig', routeDecision: digestDecision })
    inbox.upsertOperation({ ...op, operationId: 'op-rec-qui', jobId: 'job-rec-qui', routeDecision: quietDecision })

    const makeSnap = (id: string, state: DelegateJobSnapshot['state']): DelegateJobSnapshot => ({
      id,
      agentId: 'coding-assistant',
      state,
      parentSessionKey: key,
      callbackOriginSessionKey: key,
      callbackOriginUserId: 'u',
      fencingEpoch: 1,
      attemptNo: 1,
      checkpointKind: 'none',
      callback: 'origin-inject',
      callbackState: 'pending',
      callbackEpoch: 1,
      kind: 'delegate',
      generation: 1,
    })

    // 1. reconcileDelegateTerminal wakes immediate & digest, keeps quiet_pill silent
    assert.equal(reconcileDelegateTerminal(inbox, makeSnap('job-rec-imm', 'killed_by_cutover'), { goal: '任务A', delivery }), true)
    assert.equal(reconcileDelegateTerminal(inbox, makeSnap('job-rec-dig', 'failed'), { goal: '任务B', delivery }), true)
    assert.equal(reconcileDelegateTerminal(inbox, makeSnap('job-rec-qui', 'failed'), { goal: '任务C', delivery }), true)

    await new Promise(resolve => setTimeout(resolve, 120))
    const replayedIds = replayed.map(r => r.jobId)
    assert.ok(replayedIds.includes('job-rec-imm'), 'immediate reconciled callback should be replayed via nudge')
    assert.ok(replayedIds.includes('job-rec-dig'), 'digest reconciled callback should be replayed via nudge')
    assert.ok(!replayedIds.includes('job-rec-qui'), 'quiet_pill must stay silent')
    assert.equal(inbox.peekPendingByPolicy('u', key, 'immediate').length, 0)
    assert.equal(inbox.peekPendingByPolicy('u', key, 'digest').length, 0)
    assert.equal(inbox.peekPendingByPolicy('u', key, 'quiet_pill').length, 1)

    // 2. _deliverInterruptedSendToAgentIntent wakes delivery via nudge
    inbox.upsertOperation({ ...op, operationId: 'op-int-imm', jobId: 'job-int-imm', routeDecision: immDecision })
    inbox.upsertOperation({ ...op, operationId: 'op-int-qui', jobId: 'job-int-qui', routeDecision: quietDecision })
    const host = {
      assistantRoutesIo: { inbox, delivery },
    } as unknown as DelegateCallbacksHost
    await _deliverInterruptedSendToAgentIntent.call(host, {
      v: 1,
      jobId: 'job-int-imm',
      agentId: 'coding-assistant',
      originSessionKey: key,
      userId: 'u',
      goal: '重启中断任务',
      createdAt: Date.now(),
    })
    await _deliverInterruptedSendToAgentIntent.call(host, {
      v: 1,
      jobId: 'job-int-qui',
      agentId: 'coding-assistant',
      originSessionKey: key,
      userId: 'u',
      goal: '静默中断任务',
      createdAt: Date.now(),
    })

    // 3. reconcileOrphanOperations finding a terminal snapshot also wakes delivery via nudge
    inbox.upsertOperation({ ...op, operationId: 'op-orph-term', jobId: 'job-orph-term', routeDecision: immDecision })
    assert.equal(reconcileOrphanOperations(inbox, {
      userId: 'u',
      liveJobIds: new Set(),
      lookupJob: id => (id === 'job-orph-term' ? makeSnap('job-orph-term', 'completed') : undefined),
      delivery,
    }), 1)

    await new Promise(resolve => setTimeout(resolve, 90))
    assert.ok(replayed.some(r => r.jobId === 'job-int-imm'), 'interrupted immediate intent should be replayed via nudge')
    assert.ok(replayed.some(r => r.jobId === 'job-orph-term'), 'orphan-reconciled terminal job should be replayed via nudge')
    assert.ok(!replayed.some(r => r.jobId === 'job-int-qui'), 'interrupted quiet_pill intent must stay silent')
    assert.equal(inbox.peekPendingByPolicy('u', key, 'immediate').length, 0)
    assert.equal(inbox.peekPendingByPolicy('u', key, 'quiet_pill').length, 2)
  } finally {
    delivery.stop()
    disableAssistantOrchestratorSession(key)
    inbox.close()
  }
})

test('Astra P1-4 & P1-5: markRead preserves pending digest delivery; terminal failure releases head-of-line queue', async () => {
  const inbox = new AssistantCallbackInbox(':memory:')
  const replayed: InjectSendToAgentCallbackArgs[] = []
  const warned: unknown[] = []
  const delivery = new AssistantCallbackDelivery(
    inbox,
    () => ({ _activeClientTurnCount: 0, userId: 'u' }),
    async args => {
      replayed.push(args)
      if (args.jobId === 'job-poison') {
        return { kind: 'permanent_failure', code: 'SESSION_GONE', message: 'gone' } as unknown as Awaited<
          ReturnType<ConstructorParameters<typeof AssistantCallbackDelivery>[2]>
        >
      }
      return { kind: 'injected' }
    },
    err => warned.push(err),
    { digestWindowMs: 25, immediateRetryDelayMs: 10, failureRetryDelayMs: 10 },
  )
  try {
    // P1-4: markRead clears unread badge without swallowing pending digest delivery
    inbox.enqueueCallback({
      userId: 'u', originSessionKey: key, jobId: 'job-dig-pending', terminalVersion: 1,
      notifyPolicy: 'digest', payload: { agentId: 'research-assistant', goal: '调研', output: '完整结论' },
    })
    assert.equal(inbox.countUnread('u'), 1)
    assert.equal(inbox.markRead('u', 'job-dig-pending'), 1)
    assert.equal(inbox.countUnread('u'), 0)
    assert.equal(inbox.peekPendingByPolicy('u', key, 'digest').length, 1, 'pending digest must remain deliverable after markRead')

    // P1-5: terminal failure on poison head-of-line item drops it and continues delivering next item
    inbox.enqueueCallback({
      userId: 'u', originSessionKey: key, jobId: 'job-poison', terminalVersion: 1,
      notifyPolicy: 'immediate', payload: { agentId: 'main', goal: '坏消息', output: 'x' },
    })
    inbox.enqueueCallback({
      userId: 'u', originSessionKey: key, jobId: 'job-good', terminalVersion: 1,
      notifyPolicy: 'immediate', payload: { agentId: 'main', goal: '正常消息', output: 'ok' },
    })
    delivery.nudge('u', key, 'immediate')
    delivery.nudge('u', key, 'digest')
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.ok(replayed.some(r => r.jobId === 'job-good'), 'subsequent immediate item must not be blocked by poison head')
    assert.ok(replayed.some(r => r.jobId === 'job-dig-pending'), 'digest marked read while pending must still deliver')
    assert.ok(warned.length >= 1)
    const poison = inbox.callbackForJob('u', 'job-poison')
    assert.equal(poison?.deliveredAt, null)
    assert.equal(poison?.payload.deliveryFailed, 1)
    assert.equal(poison?.notifyPolicy, 'quiet_pill')
  } finally {
    delivery.stop()
    inbox.close()
  }
})

test('Phase 2B: confirmations atomic lifecycle, preferences + cross-midnight quiet hours, metrics, and artifact payload', async () => {
  const inbox = new AssistantCallbackInbox(':memory:')
  const replayed: InjectSendToAgentCallbackArgs[] = []
  // 2026-12-13 15:30 UTC -> 23:30 UTC+8 (inside 22:00..08:00 quiet hours)
  const nightUtcMs = Date.UTC(2026, 11, 13, 15, 30, 0)
  // 2026-12-13 02:30 UTC -> 10:30 UTC+8 (outside 22:00..08:00 quiet hours)
  const dayUtcMs = Date.UTC(2026, 11, 13, 2, 30, 0)
  let currentNow = nightUtcMs
  const delivery = new AssistantCallbackDelivery(
    inbox,
    () => ({ _activeClientTurnCount: 0, userId: 'u' }),
    async args => {
      replayed.push(args)
      return { kind: 'injected' }
    },
    () => {},
    {
      now: () => currentNow,
      extractArtifacts: async (_uid, _sk, text) =>
        text.includes('/generated/out.md')
          ? [{ path: '/generated/out.md', name: 'out.md', kind: 'markdown' }]
          : [],
    },
  )
  try {
    // 1. Confirmations: create, list, atomic claim, race protection, expiry, cancel
    const baseDecision = await new DecisionRouter().route({ goal: '删除生产数据库' })
    const c1 = inbox.createConfirmation({
      operationId: 'op-cfm-1',
      userId: 'u',
      parentSessionKey: key,
      request: { goal: '删除生产数据库', parentSessionKey: key },
      routeDecision: baseDecision,
      reason: '涉及生产删库',
      now: 1000,
      ttlMs: 60_000,
    })
    // Same userId+operationId reuses existing pending confirmation
    const c1Again = inbox.createConfirmation({
      operationId: 'op-cfm-1',
      userId: 'u',
      parentSessionKey: key,
      request: { goal: '删除生产数据库', parentSessionKey: key },
      routeDecision: baseDecision,
      reason: '涉及生产删库',
      now: 2000,
    })
    assert.equal(c1Again.confirmationId, c1.confirmationId)
    assert.equal(inbox.listPendingConfirmations('u', 5000).length, 1)
    assert.equal(inbox.listPendingConfirmations('other', 5000).length, 0)

    // Cross-user claim rejected 404
    const wrongUser = inbox.claimConfirmationForApprove(c1.confirmationId, 'other', 5000)
    assert.equal(wrongUser.ok, false)
    if (!wrongUser.ok) assert.equal(wrongUser.status, 404)

    // First claim succeeds, second concurrent claim gets 409
    const claimed = inbox.claimConfirmationForApprove(c1.confirmationId, 'u', 5000)
    assert.equal(claimed.ok, true)
    const doubleClaim = inbox.claimConfirmationForApprove(c1.confirmationId, 'u', 5001)
    assert.equal(doubleClaim.ok, false)
    if (!doubleClaim.ok) assert.equal(doubleClaim.status, 409)

    // Expired confirmation returns 410
    const cExp = inbox.createConfirmation({
      operationId: 'op-cfm-exp',
      userId: 'u',
      parentSessionKey: key,
      request: { goal: 'rm -rf /tmp/x', parentSessionKey: key },
      routeDecision: baseDecision,
      reason: '高危',
      now: 1000,
      ttlMs: 500,
    })
    const expClaim = inbox.claimConfirmationForApprove(cExp.confirmationId, 'u', 2000)
    assert.equal(expClaim.ok, false)
    if (!expClaim.ok) assert.equal(expClaim.status, 410)

    // Cancel flow
    const cCancel = inbox.createConfirmation({
      operationId: 'op-cfm-cancel',
      userId: 'u',
      parentSessionKey: key,
      request: { goal: '退款', parentSessionKey: key },
      routeDecision: baseDecision,
      reason: '计费风险',
      now: 1000,
    })
    assert.equal(inbox.cancelConfirmation(cCancel.confirmationId, 'u', 1100).ok, true)
    assert.equal(inbox.listPendingConfirmations('u', 1200).length, 0)

    // 2. Preferences + cross-midnight quiet hours downgrade
    const prefs = inbox.updatePreferences('u', {
      defaultNotifyPolicy: 'immediate',
      quietHoursEnabled: true,
      quietHoursStart: '22:00',
      quietHoursEnd: '08:00',
      timezoneOffsetMinutes: 480,
      budgetNoticeEnabled: false,
    })
    assert.equal(isWithinQuietHours(prefs, nightUtcMs), true)
    assert.equal(isWithinQuietHours(prefs, Date.UTC(2026, 11, 13, 23, 30, 0)), true) // 07:30 UTC+8
    assert.equal(isWithinQuietHours(prefs, dayUtcMs), false)

    // Non-high-risk immediate callback during quiet hours downgrades to quiet_pill and saves artifacts
    let liveInjected = 0
    await delivery.accept(
      {
        parentSessionKey: key,
        userId: 'u',
        jobId: 'job-night-normal',
        agentId: 'coding-assistant',
        goal: '整理报告',
        output: '结果已写入 /generated/out.md',
        once: true,
      },
      key,
      async () => {
        liveInjected++
        return { kind: 'injected' }
      },
    )
    assert.equal(liveInjected, 0, 'non-high-risk immediate must downgrade to quiet_pill in quiet hours')
    const nightRow = inbox.listRecentItems('u').find(r => r.jobId === 'job-night-normal')
    assert.equal(nightRow?.notifyPolicy, 'quiet_pill')
    assert.deepEqual(nightRow?.payload.artifacts, [
      { path: '/generated/out.md', name: 'out.md', kind: 'markdown' },
    ])

    // High-risk immediate callback during quiet hours STILL injects immediately!
    inbox.upsertOperation({
      operationId: 'op-night-risk',
      userId: 'u',
      requestHash: 'h-risk',
      jobId: 'job-night-risk',
      agentId: 'platform-admin-ops',
      status: 'running',
      routeDecision: baseDecision,
    })
    await delivery.accept(
      {
        parentSessionKey: key,
        userId: 'u',
        jobId: 'job-night-risk',
        agentId: 'platform-admin-ops',
        goal: '高危任务',
        output: '已完成',
        once: true,
      },
      key,
      async () => {
        liveInjected++
        return { kind: 'injected' }
      },
    )
    assert.equal(liveInjected, 1, 'high-risk immediate must NOT be silenced by quiet hours')

    // 3. Metrics aggregation
    currentNow = dayUtcMs
    inbox.recordMetric({ userId: 'u', event: 'dispatches', jobId: 'j1', createdAt: dayUtcMs - 1000 })
    inbox.recordMetric({ userId: 'u', event: 'confirmations_requested', createdAt: dayUtcMs - 900 })
    inbox.recordMetric({ userId: 'u', event: 'confirmations_approved', createdAt: dayUtcMs - 800 })
    inbox.recordMetric({ userId: 'u', event: 'retries', createdAt: dayUtcMs - 700 })
    inbox.recordMetric({ userId: 'u', event: 'completed', jobId: 'j1', durationMs: 4000, createdAt: dayUtcMs - 500 })
    const metrics = inbox.getMetrics('u', 24, dayUtcMs)
    assert.equal(metrics.counts.dispatches, 1)
    assert.equal(metrics.counts.confirmationsRequested, 1)
    assert.equal(metrics.counts.confirmationsApproved, 1)
    assert.equal(metrics.counts.retries, 1)
    assert.ok(metrics.counts.completed >= 1)
    assert.ok(typeof metrics.avgDurationMs === 'number' && metrics.avgDurationMs >= 0)
  } finally {
    delivery.stop()
    inbox.close()
  }
})

test('Phase 3A P0-4: migrates legacy assistant_confirmations table without confirmation_kind and persists budget confirmations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-confirm-mig-'))
  const dbPath = join(dir, 'legacy.db')
  try {
    const rawDb = new Database(dbPath)
    rawDb.exec(`
      CREATE TABLE assistant_confirmations (
        confirmation_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        parent_session_key TEXT NOT NULL,
        request_json TEXT NOT NULL,
        route_decision_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        risk_alert INTEGER NOT NULL,
        injection_risk INTEGER NOT NULL,
        status TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
    const legacyDecision = {
      source: 'heuristic_rules',
      latencyMs: 1,
      routeAction: 'clarify_first',
      routeActionConfidence: 0.9,
      specialistKey: 'ops_admin',
      specialistConfidence: 0.9,
      targetAgentId: 'platform-admin-ops',
      complexityTier: 'heavy',
      complexityConfidence: 0.9,
      escalatedByConfidence: false,
      recommendedModel: 'gpt-6.3-astra',
      recommendedEffort: 'high',
      execMode: 'single_worker',
      execModeConfidence: 0.9,
      riskAlert: true,
      riskProbability: 0.9,
      injectionRisk: false,
      injectionProbability: 0,
      notifyPolicy: 'immediate',
    } as const
    rawDb
      .prepare(
        `INSERT INTO assistant_confirmations (
          confirmation_id, operation_id, user_id, parent_session_key,
          request_json, route_decision_json, reason, risk_alert, injection_risk,
          status, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 'pending', ?, 1000, 1000)`,
      )
      .run(
        'cfm-legacy-1',
        'op-legacy-1',
        'u',
        key,
        JSON.stringify({ goal: '删库', parentSessionKey: key }),
        JSON.stringify(legacyDecision),
        '高危操作',
        Date.now() + 600_000,
      )
    rawDb.close()

    let inbox = new AssistantCallbackInbox(dbPath)
    try {
      const legacy = inbox.getConfirmation('cfm-legacy-1')
      assert.ok(legacy)
      assert.equal(legacy.confirmationKind, 'risk')
      assert.equal(legacy.riskAlert, true)

      const budget = inbox.createConfirmation({
        confirmationId: 'cfm-budget-1',
        operationId: 'op-budget-1',
        userId: 'u',
        parentSessionKey: key,
        request: { goal: '深度调研全部竞品', parentSessionKey: key },
        routeDecision: { ...legacyDecision, riskAlert: false, riskProbability: 0 },
        confirmationKind: 'budget',
        reason: '该任务预计耗时较长且额度消耗较高',
      })
      assert.equal(budget.confirmationKind, 'budget')
      assert.equal(budget.riskAlert, false)
    } finally {
      inbox.close()
    }

    inbox = new AssistantCallbackInbox(dbPath)
    try {
      assert.equal(inbox.getConfirmation('cfm-legacy-1')?.confirmationKind, 'risk')
      assert.equal(inbox.getConfirmation('cfm-budget-1')?.confirmationKind, 'budget')
    } finally {
      inbox.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Phase 3A P0-2 audit: steered cancel_and_redispatch suppresses spurious cancelled callback in reconcile & delivery', async () => {
  const inbox = new AssistantCallbackInbox(':memory:')
  const delivery = new AssistantCallbackDelivery(
    inbox,
    () => ({ _activeClientTurnCount: 0, userId: 'u' }),
    async () => ({ kind: 'injected' }),
    error => { throw error },
  )
  enableAssistantOrchestratorSession(key)
  markSteeredReplacedJob('job-steered-old')
  try {
    inbox.setMode('u', key, true)
    inbox.upsertOperation({
      operationId: 'op-steered-old',
      userId: 'u',
      requestHash: 'h-steered',
      jobId: 'job-steered-old',
      agentId: 'research-assistant',
      status: 'running',
    })
    const cancelledSnap: DelegateJobSnapshot = {
      id: 'job-steered-old',
      agentId: 'research-assistant',
      state: 'cancelled',
      parentSessionKey: key,
      callbackOriginSessionKey: key,
      callbackOriginUserId: 'u',
      fencingEpoch: 1,
      attemptNo: 1,
      checkpointKind: 'none',
      callback: 'origin-inject',
      callbackState: 'pending',
      callbackEpoch: 1,
      kind: 'delegate',
      generation: 1,
    }
    assert.equal(reconcileDelegateTerminal(inbox, cancelledSnap, { goal: '旧调研', delivery }), true)
    assert.equal(inbox.byJob('job-steered-old')?.status, 'cancelled')
    assert.equal(inbox.hasCallbackForJob('u', 'job-steered-old'), false)

    let injected = 0
    const res = await delivery.accept(
      {
        parentSessionKey: key,
        userId: 'u',
        jobId: 'job-steered-old',
        agentId: 'research-assistant',
        goal: '旧调研',
        error: '已取消',
        once: true,
      },
      key,
      async () => {
        injected++
        return { kind: 'injected' }
      },
    )
    assert.equal(res.kind, 'injected')
    assert.equal(injected, 0)
    assert.equal(inbox.hasCallbackForJob('u', 'job-steered-old'), false)
  } finally {
    unmarkSteeredReplacedJob('job-steered-old')
    delivery.stop()
    disableAssistantOrchestratorSession(key)
    inbox.close()
  }
})

test('Phase 3B-2: migrates legacy assistant_preferences without chat_apps_sync_enabled and gates callback chatApps pushes by sync flag & quietHours', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-pref-chatapps-'))
  const dbPath = join(dir, 'legacy-prefs.db')
  try {
    const rawDb = new Database(dbPath)
    rawDb.exec(`
      CREATE TABLE assistant_preferences (
        user_id TEXT PRIMARY KEY,
        default_notify_policy TEXT NOT NULL DEFAULT 'immediate'
          CHECK(default_notify_policy IN ('immediate','quiet_pill','digest')),
        quiet_hours_enabled INTEGER NOT NULL DEFAULT 0,
        quiet_hours_start TEXT NOT NULL DEFAULT '22:00',
        quiet_hours_end TEXT NOT NULL DEFAULT '08:00',
        timezone_offset_minutes INTEGER NOT NULL DEFAULT 480,
        budget_notice_enabled INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO assistant_preferences (
        user_id, default_notify_policy, quiet_hours_enabled, quiet_hours_start,
        quiet_hours_end, timezone_offset_minutes, budget_notice_enabled, updated_at
      ) VALUES ('u-legacy', 'immediate', 1, '22:00', '08:00', 480, 1, 1000);
    `)
    rawDb.close()

    let inbox = new AssistantCallbackInbox(dbPath)
    try {
      const migrated = inbox.getPreferences('u-legacy')
      assert.equal(migrated.chatAppsSyncEnabled, false)
      assert.equal(migrated.quietHoursEnabled, true)

      const updated = inbox.updatePreferences('u-legacy', { chatAppsSyncEnabled: true }, 2000)
      assert.equal(updated.chatAppsSyncEnabled, true)
      assert.equal(updated.quietHoursEnabled, true)
    } finally {
      inbox.close()
    }

    // Reopen to verify persistence across restarts
    inbox = new AssistantCallbackInbox(dbPath)
    const nightUtcMs = Date.UTC(2026, 11, 13, 15, 30, 0) // 23:30 UTC+8 (inside quietHours)
    const dayUtcMs = Date.UTC(2026, 11, 13, 2, 30, 0) // 10:30 UTC+8 (outside quietHours)
    let currentNow = nightUtcMs
    const chatPushes: Array<{ userId: string; outboundId: string; kind: string; text: string }> = []
    const delivery = new AssistantCallbackDelivery(
      inbox,
      () => ({ _activeClientTurnCount: 0, userId: 'u-legacy' }),
      async () => ({ kind: 'injected' }),
      error => { throw error },
      {
        now: () => currentNow,
        pushChatAppsNotification: (userId, input) => chatPushes.push({ userId, ...input }),
      },
    )
    enableAssistantOrchestratorSession(key)
    try {
      assert.equal(inbox.getPreferences('u-legacy').chatAppsSyncEnabled, true)

      // 1. Inside quiet hours: normal callback downgrades to quiet_pill and must NOT push to chatApps
      await delivery.accept(
        {
          parentSessionKey: key,
          userId: 'u-legacy',
          jobId: 'job-quiet-night',
          agentId: 'research-assistant',
          goal: '夜间调研',
          output: '调研结论',
          once: true,
        },
        key,
        async () => ({ kind: 'injected' }),
      )
      assert.equal(chatPushes.length, 0)

      // 2. Inside quiet hours: high-risk callback breaks silence and DOES push to chatApps
      const riskDecision = await new DecisionRouter().route({ goal: '删除生产表' })
      inbox.upsertOperation({
        operationId: 'op-night-highrisk',
        userId: 'u-legacy',
        requestHash: 'h-hr',
        jobId: 'job-night-highrisk',
        agentId: 'platform-admin-ops',
        status: 'running',
        routeDecision: riskDecision,
      })
      await delivery.accept(
        {
          parentSessionKey: key,
          userId: 'u-legacy',
          jobId: 'job-night-highrisk',
          agentId: 'platform-admin-ops',
          goal: '高危维护',
          output: '已完成高危变更',
          once: true,
        },
        key,
        async () => ({ kind: 'injected' }),
      )
      assert.equal(chatPushes.length, 1)
      assert.equal(chatPushes[0].outboundId, 'cb-job-night-highrisk')
      assert.equal(chatPushes[0].kind, 'callback')
      assert.match(chatPushes[0].text, /高危维护/)

      // 3. Outside quiet hours: reconcileDelegateTerminal pushes completed & failed, skips cancelled
      currentNow = dayUtcMs
      const baseSnap: DelegateJobSnapshot = {
        id: 'job-rec-ok',
        agentId: 'coding-assistant',
        state: 'completed',
        parentSessionKey: key,
        callbackOriginSessionKey: key,
        callbackOriginUserId: 'u-legacy',
        fencingEpoch: 1,
        attemptNo: 1,
        checkpointKind: 'none',
        callback: 'origin-inject',
        callbackState: 'pending',
        callbackEpoch: 1,
        kind: 'delegate',
        generation: 1,
        result: { httpStatus: 200, body: { output: '构建全绿' } },
      }
      reconcileDelegateTerminal(inbox, baseSnap, {
        goal: '跑完测试',
        now: () => currentNow,
        pushChatAppsNotification: (userId, input) => chatPushes.push({ userId, ...input }),
      })
      assert.equal(chatPushes.length, 2)
      assert.equal(chatPushes[1].outboundId, 'cb-job-rec-ok')
      assert.match(chatPushes[1].text, /构建全绿/)

      // Cancelled job must NOT push to chatApps
      reconcileDelegateTerminal(
        inbox,
        { ...baseSnap, id: 'job-rec-cancel', state: 'cancelled', result: undefined },
        {
          goal: '已取消任务',
          now: () => currentNow,
          pushChatAppsNotification: (userId, input) => chatPushes.push({ userId, ...input }),
        },
      )
      assert.equal(chatPushes.length, 2)

      // 4. Turning off chatAppsSyncEnabled stops pushes completely
      inbox.updatePreferences('u-legacy', { chatAppsSyncEnabled: false }, dayUtcMs)
      await delivery.accept(
        {
          parentSessionKey: key,
          userId: 'u-legacy',
          jobId: 'job-sync-off',
          agentId: 'main',
          goal: '普通任务',
          output: '结果',
          once: true,
        },
        key,
        async () => ({ kind: 'injected' }),
      )
      assert.equal(chatPushes.length, 2)
    } finally {
      delivery.stop()
      disableAssistantOrchestratorSession(key)
      inbox.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Phase 3B-4/5: migrates legacy assistant_preferences for adaptive/desktop/reset_at, aggregates 14d learning signals, and resets cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-pref-learning-'))
  const dbPath = join(dir, 'legacy-learning.db')
  try {
    const rawDb = new Database(dbPath)
    rawDb.exec(`
      CREATE TABLE assistant_preferences (
        user_id TEXT PRIMARY KEY,
        default_notify_policy TEXT NOT NULL DEFAULT 'immediate'
          CHECK(default_notify_policy IN ('immediate','quiet_pill','digest')),
        quiet_hours_enabled INTEGER NOT NULL DEFAULT 0,
        quiet_hours_start TEXT NOT NULL DEFAULT '22:00',
        quiet_hours_end TEXT NOT NULL DEFAULT '08:00',
        timezone_offset_minutes INTEGER NOT NULL DEFAULT 480,
        budget_notice_enabled INTEGER NOT NULL DEFAULT 1,
        chat_apps_sync_enabled INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO assistant_preferences (
        user_id, default_notify_policy, quiet_hours_enabled, quiet_hours_start,
        quiet_hours_end, timezone_offset_minutes, budget_notice_enabled,
        chat_apps_sync_enabled, updated_at
      ) VALUES ('u-learn', 'digest', 1, '23:00', '07:00', 480, 1, 1, 5000);
    `)
    rawDb.close()

    const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0)
    const dayMs = 86_400_000
    let inbox = new AssistantCallbackInbox(dbPath)
    try {
      const migrated = inbox.getPreferences('u-learn')
      assert.equal(migrated.adaptiveRoutingEnabled, true)
      assert.equal(migrated.desktopNotificationsEnabled, false)
      assert.equal(migrated.defaultNotifyPolicy, 'digest')
      assert.equal(migrated.chatAppsSyncEnabled, true)

      const updated = inbox.updatePreferences(
        'u-learn',
        { desktopNotificationsEnabled: true, adaptiveRoutingEnabled: true },
        nowMs,
      )
      assert.equal(updated.desktopNotificationsEnabled, true)
      assert.equal(updated.adaptiveRoutingEnabled, true)

      // Signals older than 14d and completed older than 7d must be ignored
      inbox.recordMetric({ userId: 'u-learn', event: 'confirm_light', createdAt: nowMs - 15 * dayMs })
      inbox.recordMetric({ userId: 'u-learn', event: 'escalate_retry', createdAt: nowMs - 15 * dayMs })
      inbox.recordMetric({ userId: 'u-learn', event: 'completed', createdAt: nowMs - 8 * dayMs })

      // Below threshold (1 light, 1 escalate) -> hintSummary is null
      inbox.recordMetric({ userId: 'u-learn', event: 'confirm_light', createdAt: nowMs - 3 * dayMs })
      inbox.recordMetric({ userId: 'u-learn', event: 'escalate_retry', createdAt: nowMs - 2 * dayMs })
      inbox.recordMetric({ userId: 'u-learn', event: 'confirmations_cancelled', createdAt: nowMs - dayMs })
      inbox.recordMetric({ userId: 'u-learn', event: 'cancelled', createdAt: nowMs - dayMs })
      inbox.recordMetric({ userId: 'u-learn', event: 'completed', createdAt: nowMs - 2 * dayMs })
      inbox.recordMetric({ userId: 'u-learn', event: 'completed', createdAt: nowMs - dayMs })

      const below = inbox.getLearningSummary('u-learn', nowMs)
      assert.equal(below.enabled, true)
      assert.equal(below.lightPreferenceCount, 1)
      assert.equal(below.escalateRetryCount, 1)
      assert.equal(below.cancelledCount, 2)
      assert.equal(below.completed7dCount, 2)
      assert.equal(below.hintSummary, null)
      assert.equal(below.resetAt, null)

      // OCV5-1361: confirm_light no longer triggers quota-saving light downgrade hints
      inbox.recordMetric({ userId: 'u-learn', event: 'confirm_light', createdAt: nowMs - 10_000 })
      const lightSummary = inbox.getLearningSummary('u-learn', nowMs)
      assert.equal(lightSummary.lightPreferenceCount, 2)
      assert.equal(lightSummary.hintSummary, null)

      // 2nd escalate_retry -> quality escalation hint generated (<= 100 chars)
      inbox.recordMetric({ userId: 'u-learn', event: 'escalate_retry', createdAt: nowMs - 5_000 })
      const combined = inbox.getLearningSummary('u-learn', nowMs)
      assert.equal(combined.escalateRetryCount, 2)
      assert.ok(combined.hintSummary && combined.hintSummary.length <= 100)
      assert.match(combined.hintSummary, /强模|高档/)
      assert.doesNotMatch(combined.hintSummary, /轻量/)

      // getMetrics includes learning summary
      const metrics = inbox.getMetrics('u-learn', 168, nowMs)
      assert.deepEqual(metrics.learning, combined)

      // Disabling adaptiveRoutingEnabled suppresses hintSummary without losing counts
      inbox.updatePreferences('u-learn', { adaptiveRoutingEnabled: false }, nowMs)
      const disabled = inbox.getLearningSummary('u-learn', nowMs)
      assert.equal(disabled.enabled, false)
      assert.equal(disabled.lightPreferenceCount, 2)
      assert.equal(disabled.hintSummary, null)

      // Re-enabling restores hintSummary
      inbox.updatePreferences('u-learn', { adaptiveRoutingEnabled: true }, nowMs)
      assert.ok(inbox.getLearningSummary('u-learn', nowMs).hintSummary)

      // Reset learning signals zeroes 14d signals (including events at exact resetAt) while preserving preferences
      inbox.recordMetric({ userId: 'u-learn', event: 'confirm_light', createdAt: nowMs })
      const reset = inbox.resetLearningSignals('u-learn', nowMs)
      assert.equal(reset.lightPreferenceCount, 0)
      assert.equal(reset.escalateRetryCount, 0)
      assert.equal(reset.cancelledCount, 0)
      assert.equal(reset.completed7dCount, 2)
      assert.equal(reset.hintSummary, null)
      assert.equal(reset.resetAt, nowMs)

      // Updating unrelated preference must NOT clear learning_reset_at
      inbox.updatePreferences('u-learn', { quietHoursEnabled: false }, nowMs + 100)
      assert.equal(inbox.getLearningSummary('u-learn', nowMs + 100).resetAt, nowMs)
      assert.equal(inbox.getPreferences('u-learn').desktopNotificationsEnabled, true)

      // New signals after resetAt are counted
      inbox.recordMetric({ userId: 'u-learn', event: 'escalate_retry', createdAt: nowMs + 200 })
      inbox.recordMetric({ userId: 'u-learn', event: 'escalate_retry', createdAt: nowMs + 300 })
      const postReset = inbox.getLearningSummary('u-learn', nowMs + 400)
      assert.equal(postReset.lightPreferenceCount, 0)
      assert.equal(postReset.escalateRetryCount, 2)
      assert.ok(postReset.hintSummary && postReset.hintSummary.length <= 100)
      assert.match(postReset.hintSummary, /强模|高档/)

      // Reset works cleanly for a brand-new user without any preferences row
      const freshReset = inbox.resetLearningSignals('u-brand-new', nowMs)
      assert.equal(freshReset.enabled, true)
      assert.equal(freshReset.resetAt, nowMs)
      assert.equal(freshReset.lightPreferenceCount, 0)
    } finally {
      inbox.close()
    }

    // Reopen to confirm persistence across restart
    inbox = new AssistantCallbackInbox(dbPath)
    try {
      const persisted = inbox.getPreferences('u-learn')
      assert.equal(persisted.desktopNotificationsEnabled, true)
      assert.equal(persisted.adaptiveRoutingEnabled, true)
      assert.equal(inbox.getLearningSummary('u-learn', nowMs + 500).resetAt, nowMs)
    } finally {
      inbox.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


