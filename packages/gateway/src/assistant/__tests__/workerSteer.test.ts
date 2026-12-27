import { assistantDelegation } from '../../delegateAssistantBridge.js'
import { snapshotPeekProjection } from './bootPeekProjection.js'
import { executeAssistantAction } from '../actions.js'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import { ASSISTANT_ROUTES, type AssistantRoutesIo } from '../../routes/assistant.js'
import { dispatchRoutes } from '../../routes/routeTable.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { DecisionRouter } from '../decisionRouter.js'
import { AssistantError, AssistantOperations } from '../operations.js'
import { isSteeredReplacedJob, unmarkSteeredReplacedJob } from '../workerSteer.js'

const parentSessionId = 'web-steer'
const parentSessionKey = 'agent:main:webchat:dm:web-steer'

async function fixture(t: TestContext, goal = '检查代码') {
  const inbox = new AssistantCallbackInbox(':memory:')
  const events: string[] = []
  let seq = 0
  const io: AssistantRoutesIo = {
    executeAction: executeAssistantAction,
    readCaller: assistantDelegation.readCaller,
    snapshotPeekProjection,
    inbox,
    router: new DecisionRouter({ enabled: false }),
    operations: new AssistantOperations(inbox),
    getUserId: () => 'u',
    warn() {},
    async readBody(req) {
      let body = ''
      for await (const part of req) body += part
      return body
    },
    sendJson(res, status, data) { res.writeHead(status); res.end(JSON.stringify(data)) },
    async owner(_uid, id) { return id === parentSessionId ? { sessionId: id, agentId: 'main' } : null },
    async workers() { return { items: [] } },
    async list() { return [] },
    async peek() { return [] },
    async archive() {},
    async create() {},
    async send() { throw new Error('unexpected send') },
    async delegate(_req, input) {
      const jobId = `steer-job-${++seq}`
      events.push(`accept:${jobId}`)
      return { jobId, agentId: input.targetAgentId, status: 'running' }
    },
    async cancel(_uid, jobId, parent) {
      assert.equal(parent, parentSessionKey)
      events.push(`cancel:${jobId}`)
      return { ok: true, cancelled: true, state: 'cancelled', jobId }
    },
  }
  const server = createServer((req, res) => {
    if (!dispatchRoutes(ASSISTANT_ROUTES, io, req, res, new URL(req.url!, 'http://localhost'))) {
      res.writeHead(404).end('{}')
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.close()
    for (let i = 1; i <= seq; i++) unmarkSteeredReplacedJob(`steer-job-${i}`)
    inbox.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const base = `http://127.0.0.1:${addr.port}/api/assistant/`
  async function post(path: string, body: object) {
    const res = await fetch(base + path, { method: 'POST', body: JSON.stringify({ ...body, parentSessionId }) })
    return { status: res.status, body: await res.json() as { jobId?: string; code?: string; replacedJobId?: string } }
  }
  const initial = await post('dispatch', { goal, execMode: 'single_worker' })
  assert.equal(initial.status, 200)
  const old = initial.body.jobId!
  assert.equal(old, 'steer-job-1')
  events.length = 0
  const steer = (message = '补一份测试') => post(`workers/${old}/steer`, { message, confirmed: true })
  return { io, inbox, events, old, steer, post }
}

const { installAssistantBoardPort } = await import('../../taskboard/hostBindings.js')
installAssistantBoardPort()

test('steer: rejected replacement leaves original deliverable; retry accepts before cancelling', async t => {
  const { io, inbox, events, old, steer } = await fixture(t)
  const delegate = io.delegate
  io.delegate = async () => { throw new AssistantError(422, 'DELEGATE_REJECTED') }
  assert.equal((await steer()).status, 422)
  assert.deepEqual(events, [])
  assert.equal(inbox.byJob(old)?.status, 'running')
  assert.equal(isSteeredReplacedJob(old), false)
  io.delegate = delegate
  const retry = await steer()
  assert.equal(retry.status, 200)
  assert.equal(retry.body.replacedJobId, old)
  assert.deepEqual(events, ['accept:steer-job-2', `cancel:${old}`])
  assert.equal(inbox.byJob(old)?.status, 'cancelled')
  assert.equal(isSteeredReplacedJob(old), true)
  assert.deepEqual(inbox.listActiveOperations('u').map(op => op.jobId), [retry.body.jobId])
})

test('steer: changed instruction requires fresh risk approval; no replacement or duplicate confirmation', async t => {
  const { inbox, events, old, steer } = await fixture(t)
  assert.equal(inbox.byJob(old)?.routeDecision?.riskAlert, false)
  for (const message of ['公开发布公告', '公开发布公告', '再补一项']) {
    const result = await steer(message)
    assert.equal(result.status, 409)
    assert.equal(result.body.code, 'STEER_CONFIRMATION_REQUIRED')
  }
  const pending = inbox.listPendingConfirmations('u')
  assert.equal(pending.length, 1)
  assert.equal(pending[0].routeDecision.riskAlert, true)
  assert.match(pending[0].request.goal.slice(0, 100), /公开发布公告/)
  assert.equal(inbox.byJob(old)?.status, 'running')
  assert.equal(isSteeredReplacedJob(old), false)
  assert.deepEqual(events, [])
  assert.ok(inbox.cancelConfirmation(pending[0].confirmationId, 'u').ok)
  assert.equal((await steer()).status, 200)
})

test('steer: concurrent corrections cannot launch two replacements', async t => {
  const { io, events, inbox, old, steer } = await fixture(t)
  const delegate = io.delegate
  let entered!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  io.delegate = async (...args) => {
    io.delegate = delegate
    entered()
    await gate
    return delegate(...args)
  }
  const first = steer()
  const waiting = await Promise.race([started.then(() => true), first.then(() => false)])
  assert.ok(waiting, 'first steer did not wait for acceptance')
  try {
    assert.equal((await steer('补充另一项')).status, 409)
    assert.equal(inbox.byJob(old)?.status, 'running')
  } finally {
    release()
  }
  assert.equal((await first).status, 200)
  assert.deepEqual(events, ['accept:steer-job-2', `cancel:${old}`])
})

test('steer: cancellation conflict rolls back replacement, keeps original callback and permits retry', async t => {
  const { io, inbox, events, old, steer } = await fixture(t)
  const cancel = io.cancel
  io.cancel = async (...args) => {
    if (args[1] === old) throw new AssistantError(409, 'DELEGATE_CANCEL_CONFLICT')
    return cancel(...args)
  }
  assert.equal((await steer()).status, 409)
  assert.deepEqual(events, ['accept:steer-job-2', 'cancel:steer-job-2'])
  assert.deepEqual(inbox.listActiveOperations('u').map(op => op.jobId), [old])
  assert.equal(isSteeredReplacedJob(old), false)
  io.cancel = cancel
  assert.equal((await steer()).status, 200)
  assert.deepEqual(inbox.listActiveOperations('u').map(op => op.jobId), ['steer-job-3'])
})

test('steer: ambiguous dispatch cannot be replayed with a changed instruction', async t => {
  const { io, inbox, events, old, steer } = await fixture(t)
  io.delegate = async () => {
    events.push('request')
    throw new Error('connection lost before receipt')
  }
  assert.equal((await steer()).status, 503)
  io.operations = new AssistantOperations(inbox)
  assert.equal((await steer('另一项')).status, 409)
  assert.deepEqual(events, ['request'])
  assert.equal(inbox.byJob(old)?.status, 'running')
  assert.equal(isSteeredReplacedJob(old), false)
})

test('steer: failed or cancelled receipt is not proof of replacement', async t => {
  const { io, inbox, events, old, steer } = await fixture(t)
  const delegate = io.delegate
  for (const status of ['failed', 'cancelled'] as const) {
    io.delegate = async (...args) => ({ ...(await delegate(...args)), status })
    const result = await steer()
    assert.equal(result.status, 409)
    assert.equal(result.body.code, 'STEER_REPLACEMENT_NOT_ACCEPTED')
    assert.equal(inbox.byJob(old)?.status, 'running')
    assert.equal(isSteeredReplacedJob(old), false)
  }
  assert.deepEqual(events, ['accept:steer-job-2', 'accept:steer-job-3'])
})

test('steer: old job completed during dispatch; keep completion and withdraw new worker', async t => {
  const { io, inbox, events, old, steer } = await fixture(t)
  const cancel = io.cancel
  io.cancel = async (...args) => {
    if (args[1] !== old) return cancel(...args)
    inbox.updateOperationStatus(old, 'completed')
    return { ok: true, cancelled: false, state: 'completed' }
  }
  const result = await steer()
  assert.equal(result.status, 409)
  assert.equal(result.body.code, 'JOB_ALREADY_TERMINAL')
  assert.equal(inbox.byJob(old)?.status, 'completed')
  assert.equal(isSteeredReplacedJob(old), false)
  assert.deepEqual(events, ['accept:steer-job-2', 'cancel:steer-job-2'])
  assert.deepEqual(inbox.listActiveOperations('u'), [])
})

test('steer: neither cancellation acknowledged; show both workers and block further replacements', async t => {
  const { io, inbox, events, old, steer } = await fixture(t)
  io.cancel = async () => ({ ok: false, cancelled: false, state: 'running' })
  const result = await steer()
  assert.equal(result.status, 409)
  assert.equal(result.body.code, 'STEER_HANDOFF_UNCONFIRMED')
  assert.equal(isSteeredReplacedJob(old), false)
  assert.equal(isSteeredReplacedJob('steer-job-2'), false)
  assert.equal((await steer()).status, 409)
  assert.deepEqual(events, ['accept:steer-job-2'])
  assert.deepEqual(inbox.listActiveOperations('u').map(op => op.jobId).sort(), [old, 'steer-job-2'])
})

test('steer: a failure callback overtaking the acceptance receipt preserves the original', async t => {
  const { io, inbox, events, old, steer } = await fixture(t)
  io.emitInflightPush = (_user, reason, id) => {
    if (reason === 'worker_steered' && id) inbox.updateOperationStatus(id, 'failed')
  }
  const result = await steer()
  assert.equal(result.status, 409)
  assert.equal(result.body.code, 'STEER_REPLACEMENT_NOT_ACCEPTED')
  assert.deepEqual(events, ['accept:steer-job-2'])
  assert.deepEqual(inbox.listActiveOperations('u').map(op => op.jobId), [old])
  assert.equal(isSteeredReplacedJob(old), false)
})

test('steer: do not silently truncate the original constraints to fit the amendment', async t => {
  const { inbox, events, old, steer } = await fixture(t, `${'a'.repeat(63980)}只读核查`)
  const result = await steer()
  assert.equal(result.status, 400)
  assert.equal(result.body.code, 'STEER_GOAL_TOO_LONG')
  assert.deepEqual(events, [])
  assert.equal(inbox.byJob(old)?.status, 'running')
  assert.equal(isSteeredReplacedJob(old), false)
})

test('steer: approving the card completes the handoff exactly once, even after the HTTP steer ended', async t => {
  const { inbox, old, steer, events, post } = await fixture(t)
  assert.equal((await steer('公开发布公告')).status, 409)
  const card = inbox.listPendingConfirmations('u')[0]
  const url = `confirmations/${card.confirmationId}/resolve`
  assert.equal((await post(url, { action: 'confirm' })).status, 200)
  assert.equal((await post(url, { action: 'confirm' })).status, 409)
  assert.deepEqual(events, ['accept:steer-job-2', `cancel:${old}`])
  assert.equal(inbox.byJob(old)?.status, 'cancelled')
})
