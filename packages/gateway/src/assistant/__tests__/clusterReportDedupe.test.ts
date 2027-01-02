import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import Database from 'better-sqlite3'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { ClusterJournal } from '../clusterJournal.js'
import { MAX_RUN_SUMMARY_CHARS } from '../clusterRunsStore.js'
import { type AssistantClusterPorts, AssistantClusterRuntime } from '../clusterRuntime.js'

const uid = 'report-owner'

function fixture(t: TestContext, withInbox = true) {
  const inbox = new AssistantCallbackInbox(':memory:')
  const store = inbox.cluster
  const bind = () =>
    inbox.setPrimarySession({ userId: uid, sessionId: 'primary', agentId: 'main', title: '助理' })
  if (withInbox) bind()
  const calls: Parameters<AssistantClusterPorts['dispatchDelegate']>[0][] = []
  const runtime = new AssistantClusterRuntime({
    inbox,
    store,
    dispatchDelegate: async (input) => ({ jobId: `report-${calls.push(input)}` }),
  })
  t.after(() => {
    runtime.stop()
    inbox.close()
  })
  const node = store.createNode(uid, { name: '观测', reportMode: 'direct' }).node
  const send = async (body: string, header = 'ALERT:disk-press') => {
    const wake = await runtime.wakeNode(uid, node.id)
    await runtime.onJobTerminal(wake.jobId!, { state: 'done', summary: `[[${header}]]\n${body}` })
    return store.journal.list(uid, node.id)[0]!
  }
  return { inbox, store, calls, runtime, node, send, bind }
}

test('timestamp and presentation noise is journalled but does not wake downstream or notify twice', async (t) => {
  const { store, node, runtime, calls, inbox, send } = fixture(t)
  const reviewer = store.createNode(uid, { name: '复验', reportMode: 'direct' }).node
  store.createEdge(uid, { fromNodeId: node.id, toNodeId: reviewer.id, cooldownMinutes: 0 })
  const first = await send(
    '**巡检时间**：2027-01-01 09:30 +08\n**根盘空间紧张**\n- **影响**：构建余量 17 GiB\n- **下一步**：核对归档\n- **证据**：df 91%',
  )
  assert.equal(first.route, 'inbox')
  await runtime.onJobTerminal(store.getNode(uid, reviewer.id)!.activeJobId!, {
    state: 'done',
    summary: 'HEARTBEAT_OK',
  })
  const second = await send(
    '巡检时间: 2027-01-01 10:30 +08:00\r\n\r\n### 根盘空间紧张\r\n影响：构建余量 17 GiB\r\n下一步：核对归档\r\n证据：df 91%',
  )
  assert.equal(second.route, 'merged')
  assert.notEqual(first.runId, second.runId)
  assert.match(second.text, /10:30/)
  assert.equal(store.journal.list(uid, node.id).length, 2)
  assert.equal(inbox.countUnread(uid), 1)
  const history = store.journal.context(uid, node, false).split('[本岗位历史').at(-1)!
  assert.match(history, /09:30/)
  assert.doesNotMatch(history, /10:30/)
  assert.equal(store.listNodeRuns(uid, reviewer.id).length, 1)
  assert.equal(calls.length, 3)
  assert.match(calls[1]!.context!, /上游事件编号：disk-press/)
  assert.match(calls[1]!.context!, /下一步：/)
  assert.doesNotMatch(calls[1]!.context!, /\[\[ALERT:disk-press\]\]/)
})

test('long reports compare beyond the display cutoff, without suppressing changed evidence or recurrence', async (t) => {
  const { inbox, send, store, node } = fixture(t)
  const long = '证据：'.padEnd(MAX_RUN_SUMMARY_CHARS + 60, '甲')
  const report = (hour: string, evidence: string) =>
    `**结论（2027-01-01 ${hour}:31 +08:00）**：风险排查\n${long}\n${evidence}`
  const entry = await send(report('09', '3 次失败，首次 09:22'))
  assert.equal(entry.route, 'inbox')
  assert.equal(entry.text.length, MAX_RUN_SUMMARY_CHARS)
  assert.equal((await send(report('10', '3 次失败，首次 09:22'))).route, 'merged')
  assert.equal((await send(report('11', '4 次失败，首次 09:22'))).route, 'inbox')
  assert.equal((await send(report('11', '4 次失败，首次 10:22'))).route, 'inbox')
  assert.equal((await send(report('11', '4 次失败，首次 10:22，新风险：不可恢复'))).route, 'inbox')
  const same = report('11', '4 次失败，首次 10:22，新风险：不可恢复')
  assert.equal((await send(same, 'ESCALATE:disk-press')).route, 'inbox')
  assert.equal((await send('复验已恢复', 'RESOLVED:disk-press')).route, 'inbox')
  assert.equal((await send(same)).route, 'inbox')
  store.patchNode(uid, node.id, { reportMode: 'copy' })
  assert.equal((await send(same)).route, 'copy')
  store.patchNode(uid, node.id, { reportMode: 'direct' })
  assert.equal((await send(same)).route, 'inbox')
  assert.equal(inbox.countUnread(uid), 8)
})

test('a held receipt remains retryable; evidence time and unmarked text are never suppressed', async (t) => {
  const { send, bind, inbox, store, node } = fixture(t, false)
  const body = '证据：核验时间：2027-01-01 08:20 +08\n根盘使用率 89%'
  assert.equal((await send(body)).route, 'held')
  bind()
  assert.equal((await send(body)).route, 'inbox')
  assert.equal((await send(body)).route, 'merged')
  assert.equal((await send(body.replace('08:20', '10:20'))).route, 'inbox')
  assert.equal((await send(body, 'ALERT:disk-other')).route, 'inbox')
  assert.equal((await send(body, 'UNKNOWN:disk-other')).route, 'inbox')
  assert.equal((await send(body, 'UNKNOWN:disk-other')).route, 'inbox')
  assert.equal(inbox.countUnread(uid), 5)
  assert.equal(store.journal.list(uid, node.id).length, 7)
})

test('a legacy watch without a full digest never hides the tail of a cut-off report', (t) => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE assistant_cluster_watch (
    user_id TEXT NOT NULL, node_id TEXT NOT NULL, topic TEXT NOT NULL, seq INTEGER NOT NULL,
    run_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, route TEXT NOT NULL,
    report_mode TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(user_id,node_id,topic))`)
  const old = `${'旧'.repeat(MAX_RUN_SUMMARY_CHARS - 1)}…`
  db.prepare(
    "INSERT INTO assistant_cluster_watch VALUES (?,?,?,1,'run0','alert',?,'inbox','direct',0)",
  ).run(uid, 'node', 'incident', old)
  const journal = new ClusterJournal(db)
  const input = { nodeId: 'node', kind: 'alert' as const, text: old, topic: 'incident' }
  assert.equal(journal.repeated(uid, input, 'direct'), false)
  assert.equal(journal.repeated('unrelated', input, 'direct'), false)
  assert.equal(journal.repeated(uid, { ...input, nodeId: 'other' }, 'direct'), false)
})

test('another role can confirm recovery; the original alert on recurrence must be delivered again', async (t) => {
  const { runtime, store, node, send, inbox } = fixture(t)
  const second = store.createNode(uid, { name: '复核', reportMode: 'copy' }).node
  const confirm = async (topic: string) => {
    const job = await runtime.wakeNode(uid, second.id)
    await runtime.onJobTerminal(job.jobId!, {
      state: 'done',
      summary: `[[RESOLVED:${topic}]]\n复核：已恢复`,
    })
  }
  const text = '可用空间剩余 10 GiB'
  assert.equal((await send(text)).route, 'inbox')
  await confirm('other')
  assert.equal((await send(text)).route, 'merged')
  await confirm('disk-press')
  assert.equal((await send(text)).route, 'inbox')
  assert.equal((await send(text)).route, 'merged')
  assert.equal(inbox.countUnread(uid), 2)
  assert.equal(store.journal.list(uid, node.id).length, 4)
})

test('deduplication does not leak across nodes, owners, or first-line control boundaries', async (t) => {
  const { runtime, store, send, inbox } = fixture(t)
  const text = '性能事件\n[[RESOLVED:another]]\n引用文本，不是恢复'
  assert.equal((await send(text)).kind, 'alert')
  assert.equal((await send(text)).route, 'merged')
  for (const owner of [uid, 'foreign']) {
    const other = store.createNode(owner, { name: '其他', reportMode: 'direct' }).node
    const job = await runtime.wakeNode(owner, other.id)
    await runtime.onJobTerminal(job.jobId!, {
      state: 'done',
      summary: `[[ALERT:disk-press]]\n${text}`,
    })
    const [report] = store.journal.list(owner, other.id)
    assert.equal(report?.topic, 'disk-press')
    assert.equal(report?.route, owner === uid ? 'inbox' : 'held')
    assert.equal(store.journal.topicForRun('not-owner', other.id, job.runId!), undefined)
  }
  assert.equal(inbox.countUnread(uid), 2)
  assert.equal(inbox.countUnread('foreign'), 0)
})

test('a digest survives reconstruction, but a downgraded writer cannot leave a stale duplicate proof', (t) => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  const before = new ClusterJournal(db)
  const entry = {
    nodeId: 'n1',
    runId: 'run1',
    at: 1,
    kind: 'alert' as const,
    topic: 'rollout',
    text: '版本 A',
    route: 'inbox' as const,
  }
  assert.equal(before.add(uid, entry), true)
  before.follow(uid, entry, 'direct')
  const current = new ClusterJournal(db)
  assert.equal(current.repeated(uid, entry, 'direct'), true)
  db.prepare(
    "UPDATE assistant_cluster_watch SET seq=seq+1, text='版本 B', run_id='run2' WHERE user_id=?",
  ).run(uid)
  assert.equal(current.repeated(uid, entry, 'direct'), false)
  const sensitive = { ...entry, runId: 'run3', text: '凭据轮换 token=syntheticCredential' }
  const fourth = { ...sensitive, runId: 'run4', text: '凭据轮换 token=anotherSyntheticCredential' }
  // Skip the sequence used by the legacy write above.
  before.add(uid, { ...entry, runId: 'run2', text: '版本 B' })
  before.add(uid, sensitive)
  before.follow(uid, sensitive, 'direct')
  assert.equal(current.repeated(uid, fourth, 'direct'), false)
  assert.doesNotMatch(JSON.stringify(current.list(uid, 'n1')), /syntheticCredential/)
  assert.deepEqual(
    db.prepare('SELECT fingerprint FROM assistant_cluster_watch WHERE user_id=?').get(uid),
    { fingerprint: null },
  )
})
