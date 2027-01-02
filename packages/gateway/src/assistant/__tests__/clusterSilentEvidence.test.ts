import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { AssistantClusterRuntime } from '../clusterRuntime.js'
import { emitClusterStreamEventForJob, MAX_RUN_STEPS } from '../clusterTrace.js'

const uid = 'cluster-evidence'

function setup(t: TestContext, withPrimary = true) {
  const inbox = new AssistantCallbackInbox(':memory:')
  const store = inbox.cluster
  if (withPrimary) inbox.setPrimarySession({ userId: uid, sessionId: 'primary', agentId: 'main', title: '助理' })
  const { node } = store.createNode(uid, {
    name: '复验', scheduleMode: 'interval', intervalHours: 1, reportMode: 'direct',
  })
  let calls = 0
  const createRuntime = () => new AssistantClusterRuntime({
    store, inbox,
    dispatchDelegate: async () => ({ jobId: `evidence-${++calls}` }),
  })
  const runtime = createRuntime()
  t.after(() => { runtime.stop(); inbox.close() })
  const result = (jobId: string, isError: boolean) => emitClusterStreamEventForJob(jobId, {
    kind: 'block', block: { kind: 'tool_result', toolName: 'check', isError, output: 'private diagnostic' },
  })
  return { inbox, store, node, runtime, createRuntime, result, calls: () => calls }
}

test('silent edge with only failed checks records an unknown result and one run-linked failure, never a cascade', async t => {
  const h = setup(t)
  const target = h.store.createNode(uid, { name: '下游' }).node
  h.store.createEdge(uid, { fromNodeId: h.node.id, toNodeId: target.id, trigger: 'always' })
  const run = await h.runtime.wakeNode(uid, h.node.id, { triggerKind: 'edge' })
  h.result(run.jobId!, true)
  h.result(run.jobId!, true)
  const terminal = { state: 'completed', summary: 'HEARTBEAT_OK\n' }
  await h.runtime.onJobTerminal(run.jobId!, terminal)
  assert.equal(await h.runtime.onJobTerminal(run.jobId!, terminal), false)
  assert.equal(terminal.state, 'completed')
  const detail = h.store.getNodeRunDetail(uid, h.node.id, run.runId!)
  assert.equal(detail.status, 'error')
  assert.match(detail.error!, /工具.*失败.*结果未知/)
  assert.equal(detail.toolCount, 2)
  assert.equal(h.store.getNode(uid, h.node.id)?.status, 'error')
  assert.equal(h.store.getNode(uid, h.node.id)?.nextRunAt, h.node.nextRunAt)
  const [entry] = h.store.journal.list(uid, h.node.id)
  assert.equal(entry?.kind, 'failure')
  assert.equal(entry?.route, 'inbox')
  assert.equal(entry?.runId, run.runId)
  assert.equal(h.inbox.clusterReceipts(uid)[0]?.directRunId, run.runId)
  const [message] = h.inbox.listUnreadCompleted(uid)
  assert.equal(message?.payload.riskAlert, true)
  assert.equal(message?.payload.output, detail.error)
  assert.doesNotMatch(detail.error!, /private diagnostic/)
  assert.equal(h.calls(), 1)
  assert.equal(h.inbox.countUnread(uid), 1)
})

test('an undelivered check can alert on the next run; repeated alerts stop until a healthy check', async t => {
  const h = setup(t, false)
  const check = async (failed: boolean) => {
    const run = await h.runtime.wakeNode(uid, h.node.id)
    h.result(run.jobId!, failed)
    await h.runtime.onJobTerminal(run.jobId!, { state: 'completed', summary: 'HEARTBEAT_OK' })
  }
  await check(true)
  assert.equal(h.store.journal.list(uid, h.node.id)[0]?.route, 'held')
  h.inbox.setPrimarySession({ userId: uid, sessionId: 'primary', agentId: 'main', title: '助理' })
  await check(true)
  await check(true)
  assert.equal(h.inbox.countUnread(uid), 1)
  await check(false)
  await check(true)
  assert.equal(h.inbox.countUnread(uid), 2)
})

test('no tools, successful retry, and a success past the trace cap preserve normal silence; reports remain reports', async t => {
  const h = setup(t)
  const finish = async (results: boolean[], summary = 'HEARTBEAT_OK') => {
    const run = await h.runtime.wakeNode(uid, h.node.id)
    for (const failed of results) h.result(run.jobId!, failed)
    await h.runtime.onJobTerminal(run.jobId!, { state: 'done', summary })
    return h.store.getNodeRunDetail(uid, h.node.id, run.runId!).status
  }
  assert.equal(await finish([]), 'silent')
  assert.equal(await finish([true, false]), 'silent')
  assert.equal(await finish([...Array<boolean>(MAX_RUN_STEPS).fill(true), false]), 'silent')
  assert.equal(h.inbox.countUnread(uid), 0)
  assert.equal(await finish([true], '本轮无法独立复验'), 'completed')
  assert.equal(h.store.journal.list(uid, h.node.id)[0]?.text, '本轮无法独立复验')
})

test('reconciliation uses persisted evidence for the exact job; a failed trial never publishes', async t => {
  const h = setup(t)
  const run = await h.runtime.wakeNode(uid, h.node.id, { triggerKind: 'interval' })
  h.result(run.jobId!, true)
  h.runtime.onMilestone(run.jobId!, '检查已结束')
  h.runtime.stop()
  const runtime = h.createRuntime()
  t.after(() => runtime.stop())
  await runtime.onJobTerminal(run.jobId!, { state: 'completed', summary: '' })
  assert.equal(h.store.getNodeRunDetail(uid, h.node.id, run.runId!).status, 'error')
  assert.equal(h.inbox.countUnread(uid), 1)
  const trial = await runtime.wakeNode(uid, h.node.id, { trial: true })
  h.result(trial.jobId!, true)
  await runtime.onJobTerminal(trial.jobId!, { state: 'completed', summary: 'HEARTBEAT_OK' })
  assert.equal(h.store.getNodeRunDetail(uid, h.node.id, trial.runId!).status, 'error')
  assert.equal(h.store.journal.list(uid, h.node.id).length, 1)
  assert.equal(h.inbox.countUnread(uid), 1)
})

test('receipt rollback keeps unflushed tool failures for terminal reconciliation', async t => {
  const h = setup(t)
  const run = await h.runtime.wakeNode(uid, h.node.id)
  h.result(run.jobId!, true)
  const finish = () => h.runtime.onJobTerminal(run.jobId!, { state: 'completed', summary: 'HEARTBEAT_OK' })
  const enqueue = h.inbox.enqueueCallback.bind(h.inbox)
  h.inbox.enqueueCallback = () => { throw Object.assign(new Error('busy receipt'), { code: 'SQLITE_BUSY' }) }
  await assert.rejects(finish(), /busy receipt/)
  assert.equal(h.store.getNode(uid, h.node.id)?.activeJobId, run.jobId)
  h.inbox.enqueueCallback = enqueue
  await finish()
  assert.equal(h.store.getNodeRunDetail(uid, h.node.id, run.runId!).status, 'error')
  assert.equal(h.inbox.countUnread(uid), 1)
})
