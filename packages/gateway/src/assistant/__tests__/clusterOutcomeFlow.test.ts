import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import type { ClusterOutcome, ClusterOutcomeRequest } from '@openclaude/protocol'
import Database from 'better-sqlite3'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { AssistantClusterRuntime, type ClusterWakeOptions } from '../clusterRuntime.js'

const uid = 'outcome-owner'
const alert = '[[ALERT:edge-timeout]]\n回调超时\n影响：3 个请求未送达\n下一步：对账\n证据：探针 503'
const evidence = '回放原失败请求 3/3 成功，确认收件箱无重复'
const identifier = 'QA-42'

function setup(t: TestContext, file = ':memory:') {
  const inbox = new AssistantCallbackInbox(file)
  const store = inbox.cluster
  inbox.setPrimarySession({ userId: uid, sessionId: 'primary', agentId: 'main', title: '助理' })
  const qa = store.createNode(uid, { name: '质量总监', reportMode: 'direct' }).node
  const rd = store.createNode(uid, { name: '研发主管', reportMode: 'copy' }).node
  const ticket = { id: 'ticket-1', identifier, title: '核对消息回执', status: 'running' }
  let calls = 0
  let available = true
  const runtime = new AssistantClusterRuntime({
    store,
    inbox,
    dispatchDelegate: async () => ({ jobId: `outcome-${++calls}` }),
    lookupTickets: (owner, wanted) =>
      !available || owner !== uid ? null : wanted.includes(identifier) ? [{ ...ticket }] : [],
  })
  const snapshot = (owner = uid) => runtime.getSnapshot(owner)
  const current = () => {
    const items = snapshot().outcomes
    assert.ok(items)
    assert.equal(items.length, 1)
    return items[0]!
  }
  const report = async (body = alert, node = qa, options?: ClusterWakeOptions) => {
    const run = await runtime.wakeNode(uid, node.id, options)
    await runtime.onJobTerminal(run.jobId!, { state: 'done', summary: body })
    return run
  }
  const change = async (
    row: ClusterOutcome,
    action: ClusterOutcomeRequest['action'],
    args: Pick<ClusterOutcomeRequest, 'identifier' | 'ownerNodeId' | 'evidence'> = {},
    owner = uid,
  ) => {
    const result = await runtime.handleHttp('clusterCommand', owner, '', {
      outcome: { id: row.id, expectedVersion: row.version, action, ...args },
    })
    assert.ok('snapshot' in result)
    return result.snapshot
  }
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    runtime.stop()
    inbox.close()
  }
  t.after(stop)
  return {
    store,
    stop,
    inbox,
    qa,
    rd,
    runtime,
    ticket,
    report,
    change,
    current,
    snapshot,
    calls: () => calls,
    setAvailable: (value: boolean) => {
      available = value
    },
  }
}

test('shared incident IDs combine reports across roles without counting retries as new incidents', async (t) => {
  const h = setup(t)
  const first = await h.report()
  assert.equal(
    await h.runtime.onJobTerminal(first.jobId!, { state: 'done', summary: alert }),
    false,
  )
  const initial = h.current()
  assert.equal(initial.state, 'open')
  assert.equal(initial.topic, 'edge-timeout')
  assert.equal(initial.count, 1)
  assert.equal(initial.latestRunId, first.runId)
  await h.report()
  assert.equal(h.current().merged, 1)
  assert.equal(h.inbox.countUnread(uid), 1)
  const update = await h.report('[[UPDATE:edge-timeout]]\n已补送 2 个，剩余 1 个', h.rd)
  const combined = h.current()
  assert.equal(combined.id, initial.id)
  assert.deepEqual(new Set(combined.nodeIds), new Set([h.qa.id, h.rd.id]))
  assert.equal(combined.latestRunId, update.runId)
  assert.equal(combined.count, 3)
  assert.equal(h.snapshot().outcomeStats?.reports, 3)
  assert.equal(h.snapshot().outcomeStats?.merged, 1)
  assert.equal(h.inbox.countUnread(uid), 1)
  await h.report(alert.replace('3 个', '5 个'))
  assert.equal(h.inbox.countUnread(uid), 2)
  assert.equal(h.current().count, 4)
  assert.equal(h.current().merged, 1)
})

test('private conversations, trials and silence never enter the outcome list; untagged reports stay independent', async (t) => {
  const h = setup(t)
  await h.report('[[ESCALATE:private]]\n私聊内容', h.qa, { conversation: true, prompt: '内部问题' })
  await h.report('[[ALERT:trial]]\n试跑内容', h.qa, { trial: true })
  await h.report('HEARTBEAT_OK')
  assert.equal(h.snapshot().outcomeStats?.reports, 0)
  await h.report('未标号的第一份回访')
  await h.report('未标号的另一份回访')
  const snapshot = h.snapshot()
  assert.equal(snapshot.outcomes?.length, 2)
  assert.doesNotMatch(JSON.stringify(snapshot.outcomes), /私聊内容|试跑内容|内部问题/)
  assert.equal(h.inbox.countUnread(uid), 2)
})

test('read receipts and recovery signals cannot close a case; attestation is explicit and recurrence reopens it', async (t) => {
  const h = setup(t)
  await h.report()
  const directJobId = h.inbox.clusterReceipts(uid)[0]!.directJobId!
  assert.equal(h.inbox.markRead(uid, directJobId), 1)
  const row = h.current()
  assert.equal(row.state, 'open')
  await assert.rejects(h.change(row, 'close', { evidence }), /INVALID_STATE/)
  const before = h.snapshot().revision
  const claimed = await h.change(row, 'follow', { ownerNodeId: h.rd.id })
  assert.ok(claimed.revision > before)
  assert.equal(h.current().state, 'following')
  assert.equal(h.current().ownerNodeId, h.rd.id)
  await h.report('[[RESOLVED:edge-timeout]]\n队列积压已清零')
  const waiting = h.current()
  assert.equal(waiting.state, 'verify')
  assert.equal(waiting.ownerNodeId, h.rd.id)
  await assert.rejects(h.change(waiting, 'close', { evidence: '   ' }), /EVIDENCE_REQUIRED/)
  await h.change(waiting, 'close', { evidence })
  const done = h.current()
  assert.equal(done.state, 'closed')
  assert.equal(done.evidence, evidence)
  assert.equal(h.snapshot().outcomeStats?.closed, 1)
  assert.equal(h.calls(), 2)
  await h.report(alert)
  const again = h.current()
  assert.equal(again.id, row.id)
  assert.equal(again.state, 'open')
  assert.equal(h.snapshot().outcomeStats?.closed, 0)
  assert.equal(h.inbox.countUnread(uid), 2)
})

test('a stale browser cannot override a newer decision or write into another user’s list', async (t) => {
  const h = setup(t)
  await h.report()
  const row = h.current()
  const other = 'isolated-owner'
  const stranger = h.store.createNode(other, { name: '其他岗位', reportMode: 'copy' }).node
  assert.equal(h.snapshot(other).outcomes?.length, 0)
  await assert.rejects(h.change(row, 'follow', {}, other), /NOT_FOUND/)
  await assert.rejects(h.change(row, 'follow', { ownerNodeId: stranger.id }), /OWNER_INVALID/)
  const results = await Promise.allSettled([h.change(row, 'follow'), h.change(row, 'verify')])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  const rejected = results.find((r) => r.status === 'rejected')
  assert.ok(rejected && rejected.status === 'rejected')
  assert.match(String(rejected.reason), /CONFLICT/)
  assert.ok(h.current().version > row.version)
  const run = await h.runtime.wakeNode(other, stranger.id)
  await h.runtime.onJobTerminal(run.jobId!, {
    state: 'done',
    summary: '[[ALERT:edge-timeout]]\n另一账号证据',
  })
  assert.equal(h.current().count, 1)
  assert.equal(h.snapshot(other).outcomes?.[0]?.count, 1)
  assert.doesNotMatch(JSON.stringify(h.snapshot().outcomes), /另一账号证据/)
})

test('a linked task must actually finish; a done ticket still needs separate verification and evidence', async (t) => {
  const h = setup(t)
  await h.report()
  await assert.rejects(h.change(h.current(), 'link', { identifier: 'QA-99' }), /TICKET_NOT_FOUND/)
  await h.change(h.current(), 'link', { identifier })
  assert.equal(h.current().ticket?.identifier, identifier)
  assert.equal(h.current().state, 'following')
  for (const status of ['waiting_human', 'blocked', 'canceled']) {
    h.ticket.status = status
    assert.equal(h.current().ticket?.status, status)
    assert.notEqual(h.current().state, 'closed')
    await assert.rejects(h.change(h.current(), 'close', { evidence }))
  }
  h.ticket.status = 'done'
  const waiting = h.current()
  assert.equal(waiting.state, 'verify')
  assert.equal(h.snapshot().outcomeStats?.verify, 1)
  assert.equal(h.snapshot().outcomeStats?.closed, 0)
  await h.change(waiting, 'close', { evidence })
  assert.equal(h.current().state, 'closed')
  await h.change(h.current(), 'reopen')
  assert.notEqual(h.current().state, 'closed')
  await h.change(h.current(), 'unlink')
  assert.equal(h.current().ticket, undefined)
  assert.equal(h.calls(), 1)
})

test('an unavailable board and a reused ticket identifier fail closed without exposing another task', async (t) => {
  const h = setup(t)
  await h.report()
  h.setAvailable(false)
  assert.equal(h.snapshot().outcomeBoardAvailable, false)
  await assert.rejects(h.change(h.current(), 'link', { identifier }), /BOARD_UNAVAILABLE/)
  h.setAvailable(true)
  await h.change(h.current(), 'link', { identifier })
  h.ticket.status = 'done'
  assert.equal(h.current().state, 'verify')
  h.setAvailable(false)
  await assert.rejects(h.change(h.current(), 'close', { evidence }))
  h.setAvailable(true)
  h.ticket.id = 'different-id'
  h.ticket.title = '不应显示的其他任务'
  const stale = h.current()
  assert.doesNotMatch(JSON.stringify(stale), /不应显示的其他任务/)
  assert.notEqual(stale.ticket?.status, 'done')
  await assert.rejects(h.change(stale, 'close', { evidence }))
  assert.notEqual(h.current().state, 'closed')
})

test('archival hides a sole reporter without treating it as a resolution; restoring keeps the case', async (t) => {
  const h = setup(t)
  await h.report()
  const row = h.current()
  await h.change(row, 'follow')
  h.store.patchNode(uid, h.qa.id, { archived: true })
  assert.equal(h.snapshot().outcomes?.length, 0)
  assert.equal(h.snapshot().outcomeStats?.closed, 0)
  h.store.patchNode(uid, h.qa.id, { archived: false })
  assert.equal(h.current().id, row.id)
  assert.equal(h.current().state, 'following')
  h.store.deleteNode(uid, h.qa.id)
  assert.equal(h.snapshot().outcomes?.length, 0)
})

test('a clean gateway process rebuilds the same closed history from SQLite without replaying any work', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cluster-outcomes-'))
  const file = join(dir, 'assistant.db')
  const h = setup(t, file)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await h.report()
  await h.change(h.current(), 'verify')
  await h.change(h.current(), 'close', { evidence })
  const closed = h.current()
  h.stop()
  const loader = process.execArgv.find((arg) => arg.endsWith('/v5-local-test.mjs')) ?? 'tsx'
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      loader,
      '--input-type=module',
      '-e',
      `
    import { AssistantCallbackInbox } from './packages/gateway/src/assistant/callbackInbox.ts'
    import { AssistantClusterRuntime } from './packages/gateway/src/assistant/clusterRuntime.ts'
    const inbox = new AssistantCallbackInbox(process.argv[1])
    const runtime = new AssistantClusterRuntime({
      store: inbox.cluster, inbox, dispatchDelegate: async () => { throw Error("unexpected replay") },
    })
    const user = process.argv[2]
    const snapshot = runtime.getSnapshot(user)
    console.log(JSON.stringify({items:snapshot.outcomes, unread:inbox.countUnread(user)}))
    runtime.stop()
    inbox.close()
  `,
      file,
      uid,
    ],
    { cwd: new URL('../../../../../', import.meta.url), encoding: 'utf8', timeout: 30_000 },
  )
  assert.equal(child.status, 0, child.stderr)
  const data = JSON.parse(child.stdout.trim().split('\n').at(-1)!)
  assert.equal(data.unread, 1)
  assert.deepEqual(data.items, [JSON.parse(JSON.stringify(closed))])
})

test('manual close invalidates the old fingerprint so the same alert can recur before a recovery report', async (t) => {
  const h = setup(t)
  await h.report()
  const row = h.current()
  await h.change(row, 'verify')
  await h.change(h.current(), 'close', { evidence })
  assert.equal(h.current().state, 'closed')
  await h.report()
  const again = h.current()
  assert.equal(again.id, row.id)
  assert.equal(again.state, 'open')
  assert.equal(again.merged, 0)
  assert.equal(h.inbox.countUnread(uid), 2)
})

test('a failed terminal write rolls back both the event projection and its inbox receipt', async (t) => {
  const h = setup(t)
  const job = await h.runtime.wakeNode(uid, h.qa.id)
  const finish = () => h.runtime.onJobTerminal(job.jobId!, { state: 'completed', summary: alert })
  const save = h.store.journal.follow.bind(h.store.journal)
  h.store.journal.follow = () => {
    throw Object.assign(new Error('busy writer'), { code: 'SQLITE_BUSY' })
  }
  await assert.rejects(finish(), /busy writer/)
  assert.equal(h.snapshot().outcomes?.length, 0)
  assert.equal(h.inbox.countUnread(uid), 0)
  assert.equal(h.store.getNode(uid, h.qa.id)?.activeJobId, job.jobId)
  h.store.journal.follow = save
  await finish()
  assert.equal(h.current().count, 1)
  assert.equal(h.inbox.countUnread(uid), 1)
})

test('legacy journal backfill is owner scoped, skips private text, and never regenerates notifications', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cluster-legacy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'assistant.db')
  const initial = setup(t, file)
  const { qa, rd } = initial
  initial.stop()
  // Simulate an older writer that knows about journal rows but not outcome projections.
  const legacy = new Database(file)
  try {
    const write = legacy.prepare(`INSERT INTO assistant_cluster_journal
      (user_id,node_id,run_id,at,kind,text,topic,route) VALUES (?,?,?,?,?,?,?,?)`)
    write.run(uid, qa.id, 'first', 1200, 'alert', '发现积压', 'queue', 'inbox')
    write.run(uid, rd.id, 'next', 1100, 'update', '已开始核查', 'queue', 'copy')
    write.run(uid, qa.id, 'private', 1400, 'reply', '私聊不汇总', null, 'thread')
  } finally {
    legacy.close()
  }
  for (let pass = 0; pass < 2; pass++) {
    const inbox = new AssistantCallbackInbox(file)
    const runtime = new AssistantClusterRuntime({
      store: inbox.cluster,
      inbox,
      dispatchDelegate: async () => {
        throw Error('historical receipt must not be replayed')
      },
    })
    try {
      const { outcomes, outcomeStats } = runtime.getSnapshot(uid)
      assert.ok(outcomes)
      assert.equal(outcomes.length, 1)
      assert.equal(outcomes[0]?.count, 2)
      assert.equal(outcomes[0]?.latestRunId, 'next')
      assert.equal(outcomeStats?.reports, 2)
      assert.doesNotMatch(JSON.stringify(outcomes), /私聊不汇总/)
      assert.equal(inbox.countUnread(uid), 0)
    } finally {
      runtime.stop()
      inbox.close()
    }
  }
})

test('the ordinary duty tick tracks the linked task and briefs only its assigned worker; no extra inference or automatic close', async (t) => {
  const h = setup(t)
  await h.report()
  await h.change(h.current(), 'follow', { ownerNodeId: h.rd.id })
  await h.change(h.current(), 'link', { identifier })
  const prior = h.current()
  h.ticket.status = 'done'
  await h.runtime.tick()
  assert.equal(h.calls(), 1)
  assert.ok(h.current().version > prior.version)
  assert.equal(h.current().state, 'verify')
  const now = h.current().version
  await h.runtime.tick()
  assert.equal(h.current().version, now)
  const calls: string[] = []
  const runtime = new AssistantClusterRuntime({
    store: h.store,
    inbox: h.inbox,
    lookupTickets: () => [h.ticket],
    dispatchDelegate: async ({ context }) => {
      calls.push(context ?? '')
      return { jobId: `fixture-${calls.length}` }
    },
  })
  t.after(() => runtime.stop())
  for (const [target, options] of [
    [h.rd, { triggerKind: 'interval' }],
    [h.qa, { triggerKind: 'interval' }],
    [h.rd, { triggerKind: 'webhook', trial: true }],
    [h.rd, { conversation: true, prompt: '无关问题' }],
  ] as const) {
    const run = await runtime.wakeNode(uid, target.id, options)
    await runtime.onJobTerminal(run.jobId!, { state: 'done', summary: 'HEARTBEAT_OK' })
  }
  assert.match(calls[0]!, /责任岗跟进.*\n.*QA-42/)
  assert.match(calls[0]!, /"state":"verify"/)
  for (const context of calls.slice(1)) assert.doesNotMatch(context, /QA-42|责任岗跟进/)
  assert.equal(h.current().state, 'verify')
  await h.change(h.current(), 'close', { evidence })
  h.ticket.status = 'running'
  await h.runtime.tick()
  assert.equal(h.current().state, 'following')
  assert.equal(h.current().evidence, undefined)
})

test('legacy headings yield the actual finding, not the clock or section name', async (t) => {
  const h = setup(t)
  await h.report(
    '[[ALERT:edge-timeout]]\n**核验时间**：2026-01-09 08:30 +08｜只读\n### 一、核心结论\n1. **回调超时**\n下一步：检查回执',
  )
  assert.equal(h.current().title, '回调超时')
  assert.equal(h.current().nextStep, '检查回执')
  await h.report('[[UPDATE:edge-timeout]]\n**P2 已收到两条｜2026-01-09 08:31 +08**\n- 尚缺一条')
  assert.equal(h.current().title, 'P2 已收到两条')
  assert.equal(h.current().summary, '尚缺一条')
})

test('a board snapshot racing with unlink cannot apply stale progress or present the old link', async (t) => {
  const h = setup(t)
  await h.report()
  await h.change(h.current(), 'link', { identifier })
  const linked = h.current()
  const snapshot = h.store.getSnapshot(uid, {
    lookupTickets: () => {
      h.store.outcomes.mutate(
        uid,
        { id: linked.id, expectedVersion: linked.version, action: 'unlink' },
        Date.now(),
      )
      return [{ ...h.ticket, status: 'done' }]
    },
  })
  assert.equal(snapshot.outcomes?.[0]?.ticket, undefined)
  assert.equal(snapshot.outcomes?.[0]?.state, 'following')
  assert.equal(snapshot.outcomes?.[0]?.version, linked.version + 1)
  assert.equal(h.current().ticket, undefined)
})
